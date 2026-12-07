// Shared JS expression snippets for zhihu-ios mapping rules.
// Kept in one place so edits apply cleanly across all endpoints.

export const parseNumFnExpr =
  "(v => typeof v === 'number' && isFinite(v) && v >= 0 ? Math.round(v) : undefined)";

export const stripHtmlFnExpr =
  "(s => typeof s === 'string' ? s.replace(/<br\\s*\\/?>/gi, '\\n').replace(/<\\/(p|div|li|h[1-6]|blockquote)>/gi, '\\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '\"').replace(/&#39;/g, \"'\").replace(/\\n{3,}/g, '\\n\\n').trim() : '')";

export const kindPrefixFnExpr =
  "(t => { const s = String(t || '').toLowerCase(); return s === 'article' ? 'article:' : s === 'question' ? 'question:' : s === 'pin' ? 'pin:' : 'answer:'; })";

export const renderSegmentsFnExpr =
  "(n => { const segs = (n.structured_content && Array.isArray(n.structured_content.segments)) ? n.structured_content.segments : []; const out = []; for (const s of segs) { if (!s || typeof s !== 'object') continue; if (s.type === 'paragraph' && s.paragraph && s.paragraph.text) out.push(s.paragraph.text); else if (s.type === 'heading' && s.heading && s.heading.text) out.push('#'.repeat(Math.min(6, Math.max(1, s.heading.level || 2))) + ' ' + s.heading.text); else if (s.type === 'blockquote' && s.blockquote && s.blockquote.text) out.push('> ' + s.blockquote.text); else if (s.type === 'list_node' && s.list_node && Array.isArray(s.list_node.items)) { for (const li of s.list_node.items) { if (li && li.text) out.push('- ' + li.text); } } else if (s.type === 'code_block' && s.code_block && s.code_block.content) out.push('```' + (s.code_block.language || '') + '\\n' + s.code_block.content + '\\n```'); else if (s.type === 'hr') out.push('---'); else if (s.type === 'image' && s.image && s.image.description) out.push(s.image.description); } const joined = out.join('\\n\\n').trim(); return joined || (typeof n.excerpt === 'string' ? n.excerpt.trim() : ''); })";

export const extractSegmentsMediaFnExpr =
  "(n => { const out = [], seen = {}; const clean = u => { if (typeof u !== 'string') return undefined; const s = u.split('?')[0].split('#')[0]; return /^https?:\\/\\//.test(s) ? s : undefined; }; const av = n.author && n.author.avatar && n.author.avatar.avatar_image && n.author.avatar.avatar_image.day; const uid = n.author && (n.author.id || n.author.url_token); const avu = clean(av); if (avu && uid) { const aid = 'avatar:' + String(uid); seen[aid] = 1; out.push({ id: aid, kind: 'image', role: 'avatar', url: avu }); } const segs = (n.structured_content && Array.isArray(n.structured_content.segments)) ? n.structured_content.segments : []; let firstImg = true; for (const s of segs) { if (!s || s.type !== 'image' || !s.image) continue; const raw = (Array.isArray(s.image.original_urls) && s.image.original_urls[0]) || (Array.isArray(s.image.urls) && s.image.urls[0]); const u = clean(raw); const id = String(s.image.original_token || s.image.token || (u ? u.slice(u.lastIndexOf('/') + 1) : '')).slice(0, 128); if (!u || !id || seen[id]) continue; seen[id] = 1; out.push({ id, kind: 'image', role: firstImg ? 'cover' : 'inline', url: u }); firstImg = false; if (out.length >= 32) break; } return out.length ? out : undefined; })";

export const commentIpFnExpr =
  "(c => { const tag = Array.isArray(c.comment_tag) ? c.comment_tag.find(t => t && t.type === 'ip_info' && typeof t.text === 'string' && t.text.trim()) : undefined; return tag ? tag.text.trim().slice(0, 64) : undefined; })";

export function structuredEngagementFields(nodeVar = "n") {
  const n = nodeVar;
  return {
    "attribute.likes": {
      expr: `vars.num(${n}.reaction && ${n}.reaction.statistics && ${n}.reaction.statistics.up_vote_count)`,
    },
    "attribute.collects": {
      expr: `vars.num(${n}.reaction && ${n}.reaction.statistics && ${n}.reaction.statistics.favorites)`,
    },
    "attribute.comments": {
      expr: `vars.num(${n}.reaction && ${n}.reaction.statistics && ${n}.reaction.statistics.comment_count)`,
    },
    "attribute.shares": {
      expr: `vars.num(${n}.reaction && ${n}.reaction.statistics && ${n}.reaction.statistics.share_count)`,
    },
    "attribute.ipLocation": {
      expr: `(${n}.content_end_info && typeof ${n}.content_end_info.ip_info === 'string' && ${n}.content_end_info.ip_info.trim()) ? ${n}.content_end_info.ip_info.trim().slice(0, 64) : undefined`,
    },
  };
}
