-- S4 回滚（L3）前导出三张新增受限表数据（只读；仅迁移后且表存在时可执行）
-- 用法：Supabase SQL Editor 执行，将结果整体保存为 s4_advisor_export_<timestamp>.json（受控保存）；
--       或 psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -At -f 03b-export-advisor-data.sql > s4_advisor_export_<timestamp>.json
-- 说明：04-rollback-l3.sql 会 DROP 三张表并删除其中全部数据；如需保留请先执行本文件。

SELECT jsonb_pretty(jsonb_build_object(
  'exported_at', now(),
  'database', current_database(),
  'advisor_briefs', coalesce((
    SELECT jsonb_agg(to_jsonb(b) ORDER BY b.stored_at, b.id)
    FROM assessment_private.advisor_briefs b
  ), '[]'::jsonb),
  'advisor_jobs', coalesce((
    SELECT jsonb_agg(to_jsonb(j) ORDER BY j.created_at, j.id)
    FROM assessment_private.advisor_jobs j
  ), '[]'::jsonb),
  'advisor_effect_observations', coalesce((
    SELECT jsonb_agg(to_jsonb(e) ORDER BY e.created_at, e.id)
    FROM assessment_private.advisor_effect_observations e
  ), '[]'::jsonb),
  'counts', jsonb_build_object(
    'advisor_briefs', (SELECT count(*) FROM assessment_private.advisor_briefs),
    'advisor_jobs', (SELECT count(*) FROM assessment_private.advisor_jobs),
    'advisor_effect_observations', (SELECT count(*) FROM assessment_private.advisor_effect_observations)
  )
)) AS s4_advisor_data_export;
