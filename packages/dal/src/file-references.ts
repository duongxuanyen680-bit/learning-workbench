// Keep references from trash and history as well as visible pages.
export const fileReferences = `file_refs(user_id, page_id, file_id) AS (
  SELECT user_id, page_id, json_extract(content_json, '$.props.fileId') FROM blocks
  UNION ALL SELECT b.user_id, s.page_id, json_extract(b.content_json, '$.props.fileId')
    FROM page_snapshot_blocks b JOIN page_snapshots s ON s.user_id = b.user_id AND s.id = b.snapshot_id
  UNION ALL SELECT user_id, page_id, json_extract(value_json, '$.fileId') FROM page_properties
)`;
