# 同步配置边界

同步入口仅保存实现，本地测试不连接数据源。运行需要显式指定 OPERATIONS_SYNC_ENABLED、WECOM_WORKLOAD_DOC_ID、OPERATIONS_SUPABASE_URL 和 OPERATIONS_SUPABASE_KEY，管理 API 通道还按原契约需要 OPERATIONS_SUPABASE_PROJECT_REF 与 SUPABASE_ACCESS_TOKEN。配置值由操作员通过受控渠道持有。

逐单对账另外读取 OPERATIONS_RECONCILIATION_CONFIG 指向的私有 JSON。字段是 check_start、check_end、按部门及员工的 expected、unsigned_overrides 数组（dept/day/amount/product/name/raw）和 known_account_forms 数组（dept/name/forms）。缺失时停止，避免跳过原始对账。历史实际映射从 W 的私有恢复材料核对，不提交到本仓库。140% SQL 是 sanddollar 未投放候选，不属于本地启动过程。
