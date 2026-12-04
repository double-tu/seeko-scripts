export default {
  "id": "note-like",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "POST",
    "path": "/api/sns/v1/note/like",
    "status": [
      200
    ]
  },
  "each": [
    {
      "from": {
        "expr": "input.response.json.code === 0 && (input.response.json.success === true || input.response.json.success === undefined) && input.request.json && typeof input.request.json.note_id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(input.request.json.note_id) ? [input.request.json.note_id] : []"
      },
      "as": "noteID",
      "emit": [
        {
          "type": "entity",
          "model": "post",
          "id": {
            "expr": "noteID"
          },
          "fields": {
            "attribute.viewerLiked": {
              "expr": "true"
            }
          }
        }
      ]
    }
  ]
};
