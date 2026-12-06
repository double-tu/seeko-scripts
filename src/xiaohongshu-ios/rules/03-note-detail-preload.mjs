import { noteMediaExpr, parseCountFnExpr, postEngagementFields, postPublishedAtExpr } from "../helpers.mjs";

export default {
  "id": "note-detail-preload",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "POST",
    "path": "/api/sns/v1/note/detailfeed/preload",
    "status": [
      200
    ]
  },
  "vars": {
    "parseCount": {
      "expr": parseCountFnExpr
    }
  },
  "each": [
    {
      "from": {
        "expr": "Object.values(((input.response.json.data || {}).preload_map) || {}).filter(n => n && n.id && (n.title || n.desc))"
      },
      "as": "n",
      "emit": [
        {
          "type": "entity",
          "model": "post",
          "id": {
            "expr": "n.id"
          },
          "fields": {
            "title": {
              "expr": "n.title || undefined"
            },
            "body": {
              "expr": "n.desc || undefined",
              "completeness": "partial"
            },
            "publishedAt": {
              "expr": postPublishedAtExpr("n")
            },
            "canonicalURL": {
              "expr": "'https://www.xiaohongshu.com/explore/' + n.id"
            },
            "media": {
              "expr": noteMediaExpr("n.user")
            },
            ...postEngagementFields("n")
          }
        }
      ]
    }
  ]
};
