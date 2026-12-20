-- Stop accepting new formal reports. Keep snapshots and history available for reconciliation.
BEGIN;
UPDATE assessment_private.report_settings SET accepting = false WHERE singleton;
COMMIT;
