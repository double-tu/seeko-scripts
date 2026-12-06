// Shared JS expression snippets for xiaohongshu-ios mapping rules.
// Kept in one place so edits apply across all endpoints without copy-pasting.

export function noteMediaExpr(userExpr = "n.user") {
  return "(function(){var L=Array.isArray(n.images_list)?n.images_list:undefined;var q=n.user||{};var A=typeof q.images==='string'?q.images:(typeof q.image==='string'?q.image:undefined);var U=q.userid||q.user_id||q.id;if(L===undefined&&A===undefined)return undefined;function C(u){if(typeof u!=='string')return undefined;u=u.split('?')[0].split('#')[0];if(u.indexOf('http://')!==0&&u.indexOf('https://')!==0)return undefined;var rest=u.slice(u.indexOf('://')+3);if(rest.indexOf('@')>=0||rest.length<1)return undefined;return u;}var K=Number(n.cover_image_index);if(!(K>=0&&Math.floor(K)===K))K=0;var O=[],S={};if(L!==undefined)(L||[]).forEach(function(m,i){if(!m||typeof m!=='object')return;var id=String(m.fileid||m.id||'');if(!id||id.length>512||S[id])return;var u=C(typeof m.url_size_large==='string'?m.url_size_large:(typeof m.url==='string'?m.url:undefined));if(!u)return;S[id]=1;O.push({id:id,kind:'image',role:(i===K)?'cover':'inline',url:u});});if(A!==undefined&&U){var aid='avatar:'+String(U);var au=C(A);if(au&&!S[aid]){S[aid]=1;O.unshift({id:aid,kind:'image',role:'avatar',url:au});}}return O.slice(0,32);})()".replace("var q=n.user||{};", `var q=${userExpr}||{};`);
}

export const detailEntrySourceExpr = "(() => { const s=input.request.query.source || input.request.query.source_scene || ''; const head=s.split('&')[0]; const p={}; for (const part of s.split('&').slice(1)) { const at=part.indexOf('='); if(at<0) continue; const k=part.slice(0,at); if(!['keyword','searchId','search_id'].includes(k)) continue; let v=part.slice(at+1); try { v=decodeURIComponent(v); } catch (_) {} p[k]=v; } return {kind:head==='search'?'search':head==='user_view'?'profile':head==='explore_feed'||head==='explore'?'home':undefined,keyword:p.keyword,searchID:p.searchId||p.search_id}; })()";

export function commentMediaFnExpr(paramName = "c") {
  const base = "(function(c){var L=Array.isArray(c.images_list)?c.images_list:(Array.isArray(c.pictures)?c.pictures:undefined);var q=c.user||{};var A=typeof q.images==='string'?q.images:(typeof q.image==='string'?q.image:undefined);var U=q.userid||q.user_id||q.id;if(L===undefined&&A===undefined)return undefined;function C(u){if(typeof u!=='string')return undefined;u=u.split('?')[0].split('#')[0];if(u.indexOf('http://')!==0&&u.indexOf('https://')!==0)return undefined;var rest=u.slice(u.indexOf('://')+3);if(rest.indexOf('@')>=0||rest.length<1)return undefined;return u;}var K=Number(c.cover_image_index);if(!(K>=0&&Math.floor(K)===K))K=0;var O=[],S={};if(L!==undefined)(L||[]).forEach(function(m,i){if(!m||typeof m!=='object')return;var u=C(typeof m.url_size_large==='string'?m.url_size_large:(typeof m.url==='string'?m.url:undefined));var raw=m.fileid||m.file_id||m.id;var id=typeof raw==='string'?raw:(typeof raw==='number'&&Number.isSafeInteger(raw)?String(raw):'');if(!id&&u)id=u.slice(u.lastIndexOf('/')+1).split('!')[0];if(!id||!id.trim()||id.length>512||S[id])return;S[id]=1;var image={id:id,kind:'image',role:(i===K)?'cover':'inline'};if(u)image.url=u;O.push(image);});if(A!==undefined&&U){var aid='avatar:'+String(U);var au=C(A);if(au&&!S[aid]){S[aid]=1;O.unshift({id:aid,kind:'image',role:'avatar',url:au});}}return O.slice(0,32);})";
  if (paramName === "c") return base;
  return base.replace("(function(c){", `(function(${paramName}){`).replaceAll("c.", `${paramName}.`);
}

export const parseCountFnExpr =
  "(v,m)=>typeof v==='number'&&isFinite(v)&&v>=0?Math.round(v):typeof v==='string'&&(m=/^(\\d+(?:\\.\\d+)?)([万wW])?\\+?$/.exec(v.trim().replace(/,/g,'')))?Math.round(+m[1]*(m[2]?1e4:1)):undefined";

export function postPublishedAtExpr(nodeVar = "n") {
  return `typeof ${nodeVar}.time==='number'&&${nodeVar}.time>0?${nodeVar}.time:typeof ${nodeVar}.timestamp==='number'&&${nodeVar}.timestamp>0?${nodeVar}.timestamp:typeof ${nodeVar}.create_time==='number'&&${nodeVar}.create_time>0?${nodeVar}.create_time:undefined`;
}

export function postEngagementFields(nodeVar = "n") {
  const n = nodeVar;
  return {
    "attribute.likes": {
      "expr": `vars.parseCount(${n}.liked_count ?? ${n}.likes ?? ${n}.like_count ?? (${n}.interact_info && ${n}.interact_info.liked_count))`
    },
    "attribute.collects": {
      "expr": `vars.parseCount(${n}.collected_count ?? ${n}.collect_count ?? (${n}.interact_info && ${n}.interact_info.collected_count))`
    },
    "attribute.comments": {
      "expr": `vars.parseCount(${n}.comments_count ?? ${n}.comment_count ?? (${n}.interact_info && ${n}.interact_info.comment_count))`
    },
    "attribute.shares": {
      "expr": `vars.parseCount(${n}.shared_count ?? ${n}.share_count ?? (${n}.interact_info && ${n}.interact_info.share_count))`
    },
    "attribute.ipLocation": {
      "expr": `typeof ${n}.ip_location==='string'&&${n}.ip_location.trim()?${n}.ip_location.trim().slice(0,64):undefined`
    }
  };
}

export function commentEngagementFields(nodeVar = "c") {
  const c = nodeVar;
  return {
    "attribute.likes": {
      "expr": `vars.parseCount(${c}.like_count ?? ${c}.liked_count)`
    },
    "attribute.comments": {
      "expr": `vars.parseCount(${c}.sub_comment_count ?? ${c}.sub_comments_count)`
    },
    "attribute.ipLocation": {
      "expr": `typeof ${c}.ip_location==='string'&&${c}.ip_location.trim()?${c}.ip_location.trim().slice(0,64):undefined`
    }
  };
}
