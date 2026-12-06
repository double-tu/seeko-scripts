import { noteMediaExpr, parseCountFnExpr, postEngagementFields, postPublishedAtExpr } from "../helpers.mjs";

export default {
  "id": "search-notes",
  "match": {
    "input": "http.json",
    "host": "so.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v10/search/notes",
    "status": [
      200
    ]
  },
  "each": [
    {
      "from": {
        "expr": "(((input.response.json.data || {}).items) || []).filter(x => x && x.model_type === 'note' && x.note && x.note.id && (x.note.display_title || x.note.title || x.note.desc)).map(x => x.note)"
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
              "expr": "(n.display_title || n.title) || undefined"
            },
            "body": {
              "expr": "n.desc || undefined",
              "completeness": "preview"
            },
            "authorName": {
              "expr": "(n.user && n.user.nickname) || undefined"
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
        },
        {
          "type": "memberOccurrence",
          "runID": {
            "expr": "input.request.query.search_id || input.context.sourceRecordId"
          },
          "member": {
            "model": "post",
            "id": {
              "expr": "n.id"
            }
          },
          "position": {
            "expr": "index"
          }
        }
      ]
    },
    {
      "from": {
        "expr": "vars.ai"
      },
      "as": "a",
      "emit": [
        {
          "type": "entity",
          "model": "summary",
          "id": {
            "expr": "a.i"
          },
          "fields": {
            "title": {
              "expr": "'小红书 AI 总结'+(a.q?'：'+Array.from(a.q).slice(0,180).join(''):'')"
            },
            "body": {
              "expr": "a.b",
              "completeness": "preview"
            },
            "authorName": {
              "expr": "'小红书 AI'"
            },
            "attribute.searchQuery": {
              "expr": "a.q || undefined"
            },
            "attribute.sourceDescription": {
              "expr": "a.s"
            },
            "media": {
              "expr": "a.m.length?a.m:undefined"
            }
          }
        }
      ],
      "each": [
        {
          "from": {
            "expr": "a.r"
          },
          "as": "ref",
          "emit": [
            {
              "type": "relationship",
              "from": {
                "model": "summary",
                "id": {
                  "expr": "a.i"
                }
              },
              "target": {
                "expr": "ref"
              },
              "relation": "cites"
            }
          ]
        }
      ]
    }
  ],
  "emit": [
    {
      "type": "collectionRun",
      "collection": {
        "model": "search",
        "id": {
          "expr": "input.request.query.search_id || input.context.sourceRecordId"
        }
      },
      "runID": {
        "expr": "input.request.query.search_id || input.context.sourceRecordId"
      },
      "pageContext": {
        "kind": "search",
        "searchID": {
          "expr": "input.request.query.search_id || undefined"
        },
        "page": {
          "expr": "Number(input.request.query.page) > 0 ? Number(input.request.query.page) : undefined"
        }
      },
      "queryText": {
        "expr": "input.request.query.keyword || undefined"
      }
    }
  ],
  "vars": {
    "parseCount": {
      "expr": parseCountFnExpr
    },
    "ai": {
      "expr": "(()=>{const d=input.response.json;if(d.code!==0||d.success===false)return [];let o=d.data&&d.data.onebox,a=o&&o.search_agent;let rows=o&&o.model_type==='search_agent'&&a?[{i:a.id,q:input.request.query.keyword,s:(a.dqa_footer||{}).source_title,e:a.elements}]:[];return rows.map(x=>{try{const ok=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);if(!ok(x.i)||!Array.isArray(x.e))return;let b=[],m=[],r=[],seen=false;const ref=(model,id)=>{if(ok(id)&&!r.some(v=>v.model===model&&v.id===id))r.push({model,id})};const text=t=>{if(typeof t!=='string')throw 0;return t.replace(/\\u200b/g,'').replace(/::dqa:(underline|quote):(\\{.*?\\})::/g,(raw,k,s)=>{try{let v=JSON.parse(s);if(k==='underline'&&typeof v.text==='string')return v.text;if(k==='quote'&&['note','comment'].includes(v.entity_type)&&typeof v.entity_id==='string'&&v.entity_id.split(',').every(ok)){v.entity_id.split(',').forEach(id=>ref(v.entity_type==='note'?'post':'comment',id));return ''}}catch(_){}return raw}).trim()};const add=t=>{t=text(t);if(t){seen=true;b.push(t)}};for(const e of x.e){if(!e)throw 0;if(e.element_type==='markdown')add(e.markdown.text);else if(e.element_type==='image'){for(const v of e.image.image_list){let id=v.file_id||v.fileid,u=v.url_size_large||v.url;if(!ok(id)||typeof u!=='string')throw 0;u=u.split(/[?#]/)[0];if(!/^https?:\\/\\/[A-Za-z0-9.-]+(?::[0-9]+)?\\/[^\\s]*$/.test(u))throw 0;if(!m.some(v=>v.id===id))m.push({id,kind:'image',role:'inline',url:u});b.push('![小红书 AI 总结配图]('+u+')');ref('post',v.note_id)}}else if(e.element_type==='spark'){let s=e.spark;if(s.template_name==='search_agent_highlight_summary')add(s.data.highlight_markdown);else if(s.template_name==='search_agent_original_voice'){for(const q of s.data.quotes){let t=text(q.text);if(t){seen=true;b.push('> '+t.replace(/\\n/g,'\\n> '));if(q.type==='comment'){ref('comment',q.id);ref('post',q.parent_id)}else if(q.type==='note')ref('post',q.id)}}}else if(s.template_name!=='dots_source_header')throw 0}else throw 0}let body=b.join('\\n\\n');if(!seen||m.length>32||r.length>32||encodeURIComponent(body).replace(/%../g,'x').length>102400)return;return {i:x.i,q:typeof x.q==='string'?x.q:undefined,s:typeof x.s==='string'&&x.s?x.s:undefined,b:body,m,r}}catch(_){}}).filter(Boolean)})()"
    }
  }
};
