// ═══════════════════════════════════════════════════════════════════════════
// FILE 1 — Data Source  "Load by Script"  body
// ═══════════════════════════════════════════════════════════════════════════
// WHERE TO PUT THIS:
//   System Import Sets → Data Sources → New
//   Type          : Custom (Load by Script)
//   Import Set Table  : u_tanium_aws_tag_import   ← create this first (see setup)
//   Paste everything inside the function body below into the "Script" field.
//
// The platform calls loadData(import_set_table, data_source,
//                             import_log, last_success_import_time)
// automatically when the Data Source is executed (manual, scheduled, or
// triggered via GlideImportSetTransformerWorker).
// ═══════════════════════════════════════════════════════════════════════════

(function loadData(import_set_table, data_source, import_log, last_success_import_time) {

    // Delegate everything to the Script Include so this script stays thin
    // and the real logic is version-controlled, testable, and reusable.
    var loader = new TaniumAwsTagLoader();
    loader.load(import_set_table);

})(import_set_table, data_source, import_log, last_success_import_time);


// ═══════════════════════════════════════════════════════════════════════════
// FILE 2 — Script Include  "TaniumAwsTagLoader"
// ═══════════════════════════════════════════════════════════════════════════
// WHERE TO PUT THIS:
//   System Definition → Script Includes → New
//   Name          : TaniumAwsTagLoader
//   API Name      : global.TaniumAwsTagLoader
//   Accessible from: All application scopes
//   Active        : true
// ═══════════════════════════════════════════════════════════════════════════

var TaniumAwsTagLoader = Class.create();

TaniumAwsTagLoader.prototype = {

    // ── CONFIGURATION ────────────────────────────────────────────────────────
    // Adjust these without touching any other code.

    initialize: function() {
        // Tanium sensor names — verify exact strings in:
        //   x_taniu_tan_core_tan_sensor table → search "Cloud Instance"
        this.SENSOR_INSTANCE_ID   = 'Cloud Instance ID';
        this.SENSOR_INSTANCE_TAGS = 'Cloud Instance Tags';

        // Column names returned by the multi-column "Cloud Instance Tags" sensor.
        // Check sensor record or Tanium Question Builder for exact casing.
        this.COL_TAG_KEY   = 'Tag Key';
        this.COL_TAG_VALUE = 'Tag Value';

        // How many endpoints to fetch per page. Keep ≤ 1000.
        this.PAGE_SIZE = 500;

        // true  → live data (real-time, slower, no TDS harvest required)
        // false → cached data (fast, requires sensors harvested in TDS)
        this.USE_LIVE_DATA = false;

        // Wait until 90% of matching endpoints have responded before
        // moving on (only relevant for live data mode).
        this.MIN_RESPONSE_PERCENT = 0.9;
    },

    // ── ENTRY POINT ──────────────────────────────────────────────────────────
    // Called by the Data Source "Load by Script" body above.
    // import_set_table is the GlideImportSetTable object the platform passes
    // in — calling import_set_table.insert(map) stages one row into the
    // import set staging table (u_tanium_aws_tag_import).

    load: function(import_set_table) {
        gs.info('[TaniumAwsTagLoader] Starting data load into import set.');

        var gqUtil = this._buildQuery();
        var totalRows = 0;

        // ── FIRST PAGE ───────────────────────────────────────────────────────
        var rawResponse = gqUtil.queryAsync(
            0,                        // minimumEndpointCount — 0 = no early exit
            this.MIN_RESPONSE_PERCENT,// minimumResponsePercent
            10,                       // maxRetries
            false                     // executeAsync (keep synchronous)
        );

        totalRows += this._stagePage(gqUtil, rawResponse, import_set_table);

        // ── SUBSEQUENT PAGES ─────────────────────────────────────────────────
        while (gqUtil.hasNextPage()) {
            var nextRaw = gqUtil.getNextPage();
            totalRows  += this._stagePage(gqUtil, nextRaw, import_set_table);
        }

        gs.info('[TaniumAwsTagLoader] Done. Total rows staged: ' + totalRows);
    },

    // ── BUILD QUERY ──────────────────────────────────────────────────────────
    // Returns a fully configured GatewayQueryUtil instance.
    //
    // FILTER CHOICE — why addSensorFilter, not addFilter:
    //   addFilter(path, ...)  → operates on built-in endpoint metadata fields
    //                           (serialNumber, isVirtual, os.platform, etc.)
    //                           It cannot filter on sensor readings.
    //   addSensorFilter(...)  → filters on what a sensor actually returns for
    //                           each endpoint. Works only on single-column,
    //                           no-parameter sensors — "Cloud Instance ID"
    //                           satisfies both constraints perfectly.
    //
    //   addSensorFilter('Cloud Instance ID', 'EQ', '[no results]', negated=true)
    //   reads as: "exclude endpoints where Cloud Instance ID equals [no results]"
    //   which keeps only AWS instances that actually have an Instance ID.

    _buildQuery: function() {
        var gqUtil = new x_taniu_tan_core.GatewayQueryUtil();

        if (this.USE_LIVE_DATA) {
            gqUtil.useLiveData(0); // 0 = collect from all matching endpoints
        } else {
            gqUtil.useCachedData();
        }

        gqUtil.setPageSize(this.PAGE_SIZE);

        // Cloud-only filter: keep endpoints where Cloud Instance ID ≠ "[no results]"
        gqUtil.addSensorFilter(
            this.SENSOR_INSTANCE_ID,
            'EQ',
            '[no results]',
            true             // negated = true
        );

        // Sensor 1: Cloud Instance ID — single-column, no addColumn needed
        gqUtil.addSensor(this.SENSOR_INSTANCE_ID);

        // Sensor 2: Cloud Instance Tags — multi-column.
        // Explicitly specifying columns means ONLY these come back.
        // If you skip addColumn, default columns return — which may differ
        // per Tanium version. Being explicit is safer.
        gqUtil.addSensor(this.SENSOR_INSTANCE_TAGS)
              .addColumn(this.COL_TAG_KEY)
              .addColumn(this.COL_TAG_VALUE);

        // Drop rows where every column is "[no results]" on the Tanium side.
        gqUtil.excludeNoResults(true);

        return gqUtil;
    },

    // ── STAGE ONE PAGE ───────────────────────────────────────────────────────
    // transformGatewayResponse converts the raw GraphQL-shaped response into
    // a flat { columns: [...], rows: [[...], [...]] } object.
    //
    // Each row = one tag on one endpoint, e.g.:
    //   columns: ['Cloud Instance ID', 'Tag Key', 'Tag Value']
    //   rows:  [
    //     ['i-0abc123', 'Environment', 'production'],
    //     ['i-0abc123', 'Team',        'platform'],
    //     ['i-0def456', 'Environment', 'staging'],
    //   ]
    //
    // We insert one row per tag into the import set staging table.
    // The transform map will later coalesce on cloud_instance_id + tag_key
    // to upsert into cmdb_key_value.

    _stagePage: function(gqUtil, rawResponse, import_set_table) {
        var page = gqUtil.transformGatewayResponse(rawResponse, true);

        if (!page || !page.columns || !page.rows || page.rows.length === 0) {
            gs.warn('[TaniumAwsTagLoader] Empty page — skipping.');
            return 0;
        }

        var cols = page.columns;
        var rows = page.rows;

        // Resolve column indices defensively — never assume position.
        var idxID    = cols.indexOf(this.SENSOR_INSTANCE_ID);
        var idxKey   = cols.indexOf(this.COL_TAG_KEY);
        var idxValue = cols.indexOf(this.COL_TAG_VALUE);

        if (idxID < 0 || idxKey < 0 || idxValue < 0) {
            gs.error('[TaniumAwsTagLoader] Unexpected columns: ' + JSON.stringify(cols));
            return 0;
        }

        var count = 0;

        for (var i = 0; i < rows.length; i++) {
            var row        = rows[i];
            var instanceID = row[idxID];
            var tagKey     = row[idxKey];
            var tagValue   = row[idxValue] || '';

            // Skip rows with missing/sentinel values
            if (!instanceID || instanceID === '[no results]') { continue; }
            if (!tagKey     || tagKey     === '[no results]') { continue; }

            // ── INSERT INTO IMPORT SET STAGING TABLE ─────────────────────────
            // import_set_table.insert(map) — keys must match the column names
            // of your import set table (u_tanium_aws_tag_import).
            // Convention: prefix custom columns with u_ in ServiceNow.
            import_set_table.insert({
                u_cloud_instance_id : instanceID,
                u_tag_key           : tagKey,
                u_tag_value         : tagValue
            });

            count++;
        }

        gs.info('[TaniumAwsTagLoader] Staged ' + count + ' rows from this page.');
        return count;
    },

    type: 'TaniumAwsTagLoader'
};