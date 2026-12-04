export default {
  "id": "search-ai-answer",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/agentspark/dot/messages/anchor",
    "status": [
      200
    ]
  },
  "vars": {
    "ai": {
      "expr": "(()=>{const d=input.response.json;if(d.code!==0||d.success===false)return [];let ms=(d.data||{}).messages,rows=[];if(!Array.isArray(ms))return [];const byID=new Map();let bad=false;for(const m of ms){if(m===null||m===undefined){bad=true;break}if(typeof m!=='object')continue;const g=byID.get(m.msg_id);if(g)g.push(m);else byID.set(m.msg_id,[m])}for(const a of ms){try{if(a.status!==1||typeof a.reply_to!=='string'||!a.reply_to.trim())continue;let u=(bad?ms:(byID.get(a.reply_to)||[])).find(u=>u.msg_id===a.reply_to&&u.msg_info.payloads.some(p=>p.message_type==='user_input')),v=u&&u.msg_info.extra.input_extra;if(!v||v.anchor_type!=='search_offline')continue;let o=JSON.parse(v.onebox);rows.push({i:o.id,q:o.query,e:a.msg_info.payloads.filter(p=>p.message_type==='ai_answer'&&p.element).map(p=>p.element)})}catch(_){}}return rows.map(x=>{try{const ok=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);if(!ok(x.i)||!Array.isArray(x.e))return;let b=[],m=[],r=[],seen=false;const ref=(model,id)=>{if(ok(id)&&!r.some(v=>v.model===model&&v.id===id))r.push({model,id})};const text=t=>{if(typeof t!=='string')throw 0;return t.replace(/\\u200b/g,'').replace(/::dqa:(underline|quote):(\\{.*?\\})::/g,(raw,k,s)=>{try{let v=JSON.parse(s);if(k==='underline'&&typeof v.text==='string')return v.text;if(k==='quote'&&['note','comment'].includes(v.entity_type)&&typeof v.entity_id==='string'&&v.entity_id.split(',').every(ok)){v.entity_id.split(',').forEach(id=>ref(v.entity_type==='note'?'post':'comment',id));return ''}}catch(_){}return raw}).trim()};const add=t=>{t=text(t);if(t){seen=true;b.push(t)}};for(const e of x.e){if(!e)throw 0;if(e.element_type==='markdown')add(e.markdown.text);else if(e.element_type==='image'){for(const v of e.image.image_list){let id=v.file_id||v.fileid,u=v.url_size_large||v.url;if(!ok(id)||typeof u!=='string')throw 0;u=u.split(/[?#]/)[0];if(!/^https?:\\/\\/[A-Za-z0-9.-]+(?::[0-9]+)?\\/[^\\s]*$/.test(u))throw 0;if(!m.some(v=>v.id===id))m.push({id,kind:'image',role:'inline',url:u});b.push('![小红书 AI 总结配图]('+u+')');ref('post',v.note_id)}}else if(e.element_type==='spark'){let s=e.spark;if(s.template_name==='search_agent_highlight_summary')add(s.data.highlight_markdown);else if(s.template_name==='search_agent_original_voice'){for(const q of s.data.quotes){let t=text(q.text);if(t){seen=true;b.push('> '+t.replace(/\\n/g,'\\n> '));if(q.type==='comment'){ref('comment',q.id);ref('post',q.parent_id)}else if(q.type==='note')ref('post',q.id)}}}else if(s.template_name!=='dots_source_header')throw 0}else throw 0}let body=b.join('\\n\\n');if(!seen||m.length>32||r.length>32||encodeURIComponent(body).replace(/%../g,'x').length>102400)return;return {i:x.i,q:typeof x.q==='string'?x.q:undefined,s:typeof x.s==='string'&&x.s?x.s:undefined,b:body,m,r}}catch(_){}}).filter(Boolean)})()"
    }
  },
  "each": [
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
              "completeness": "complete"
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
  ]
};
