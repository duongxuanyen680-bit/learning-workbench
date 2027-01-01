/// 引用附件的全部位置。回收站和历史版本里的引用也算。
pub const FILE_REFERENCES: &str = "file_refs(user_id, page_id, file_id) AS (
  SELECT user_id, page_id, json_extract(content_json, '$.props.fileId') FROM blocks
  UNION ALL SELECT b.user_id, s.page_id, json_extract(b.content_json, '$.props.fileId')
    FROM page_snapshot_blocks b JOIN page_snapshots s ON s.user_id = b.user_id AND s.id = b.snapshot_id
  UNION ALL SELECT user_id, page_id, json_extract(value_json, '$.fileId') FROM page_properties
)";
