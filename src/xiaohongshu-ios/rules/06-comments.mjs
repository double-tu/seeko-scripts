import { commentEngagementFields, commentMediaFnExpr, parseCountFnExpr } from "../helpers.mjs";

export default {
  "id": "comments",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v5/note/comment/list",
    "status": [
      200
    ]
  },
  "vars": {
    "noteID": {
      "expr": "input.request.query.note_id || ((((input.response.json.data || {}).comments || []).find(c => c && c.note_id) || {}).note_id)"
    },
    "commentMedia": {
      "expr": commentMediaFnExpr("c")
    },
    "parseCount": {
      "expr": parseCountFnExpr
    }
  },
  "each": [
    {
      "from": {
        "expr": "vars.noteID ? [0] : []"
      },
      "as": "pageContextRow",
      "emit": [
        {
          "type": "collectionRun",
          "collection": {
            "model": "thread",
            "id": {
              "expr": "vars.noteID"
            }
          },
          "runID": {
            "expr": "vars.noteID"
          },
          "pageContext": {
            "kind": "comments",
            "subject": {
              "model": "post",
              "id": {
                "expr": "vars.noteID"
              }
            }
          }
        }
      ],
      "each": [
        {
          "from": {
            "expr": "(((input.response.json.data || {}).comments) || []).filter(c => c && typeof c.id === 'string' && c.id.trim() && ((typeof c.content === 'string' && c.content.trim()) || (vars.commentMedia(c) || []).some(m => m.role !== 'avatar')) && (c.note_id || vars.noteID))"
          },
          "as": "c",
          "emit": [
            {
              "type": "entity",
              "model": "comment",
              "id": {
                "expr": "c.id"
              },
              "fields": {
                "title": {
                  "expr": "typeof c.content === 'string' && c.content.trim() ? c.content.slice(0, 80) : '图片评论'"
                },
                "body": {
                  "expr": "typeof c.content === 'string' ? c.content : undefined",
                  "completeness": "complete"
                },
                "authorName": {
                  "expr": "(c.user && c.user.nickname) || undefined"
                },
                "publishedAt": {
                  "expr": "typeof c.time === 'number' && c.time > 0 ? c.time : undefined"
                },
                "attribute.authorUserID": {
                  "expr": "(c.user && c.user.userid) || undefined"
                },
                "media": {
                  "expr": "vars.commentMedia(c)"
                },
                ...commentEngagementFields("c")
              },
              "parent": {
                "model": "post",
                "id": {
                  "expr": "c.note_id || vars.noteID"
                }
              }
            },
            {
              "type": "memberOccurrence",
              "runID": {
                "expr": "vars.noteID"
              },
              "member": {
                "model": "comment",
                "id": {
                  "expr": "c.id"
                }
              },
              "position": {
                "expr": "index"
              }
            }
          ],
          "each": [
            {
              "from": {
                "expr": "(Array.isArray(c.sub_comments) ? c.sub_comments : []).filter(r => r && typeof r.id === 'string' && r.id.trim() && ((typeof r.content === 'string' && r.content.trim()) || (vars.commentMedia(r) || []).some(m => m.role !== 'avatar')))"
              },
              "as": "r",
              "emit": [
                {
                  "type": "entity",
                  "model": "comment",
                  "id": {
                    "expr": "r.id"
                  },
                  "fields": {
                    "title": {
                      "expr": "typeof r.content === 'string' && r.content.trim() ? r.content.slice(0, 80) : '图片评论'"
                    },
                    "body": {
                      "expr": "typeof r.content === 'string' ? r.content : undefined",
                      "completeness": "complete"
                    },
                    "authorName": {
                      "expr": "(r.user && r.user.nickname) || undefined"
                    },
                    "publishedAt": {
                      "expr": "typeof r.time === 'number' && r.time > 0 ? r.time : undefined"
                    },
                    "attribute.authorUserID": {
                      "expr": "(r.user && r.user.userid) || undefined"
                    },
                    "media": {
                      "expr": "vars.commentMedia(r)"
                    },
                    ...commentEngagementFields("r")
                  },
                  "parent": {
                    "model": "comment",
                    "id": {
                      "expr": "(r.target_comment && typeof r.target_comment.id === 'string' && r.target_comment.id && r.target_comment.id !== r.id) ? r.target_comment.id : c.id"
                    }
                  }
                },
                {
                  "type": "memberOccurrence",
                  "runID": {
                    "expr": "vars.noteID"
                  },
                  "member": {
                    "model": "comment",
                    "id": {
                      "expr": "r.id"
                    }
                  },
                  "position": {
                    "expr": "index"
                  }
                }
              ]
            }
          ]
        }
      ]
    }
  ]
};
