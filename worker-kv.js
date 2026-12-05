/**
 * Cloudflare Worker + KV —— 免费、无需绑卡的文件接收后端
 *
 * 免费额度（Workers Free 计划，不需要支付方式）：
 *   - KV 存储 1 GB
 *   - 每天 1000 次写、100000 次读
 *   - 单条值上限 25 MB（我们的分卷 8 MB，够）
 *
 * 绑定（Worker → 设置 → 绑定）：
 *   KV 命名空间   变量名：KV
 *   Secret        变量名：UPLOAD_TOKEN
 *
 * 接口：
 *   POST /upload    表单 file, device, kind
 *   GET  /list?prefix=
 *   GET  /file?key=
 *   POST /delete    { keys: [...] }
 *   GET  /healthz
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Token",
  "Access-Control-Max-Age": "86400",
};

const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });

const safe = (s) => String(s || "x").replace(/[^\w.\-]/g, "_").slice(0, 80);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    const token = request.headers.get("X-Token") || url.searchParams.get("token") || "";
    if (!env.UPLOAD_TOKEN || token !== env.UPLOAD_TOKEN) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }

    if (url.pathname === "/healthz") {
      return json({ ok: true, service: "drop-kv", time: new Date().toISOString() });
    }

    // 上传
    if (url.pathname === "/upload" && request.method === "POST") {
      let form;
      try {
        form = await request.formData();
      } catch (e) {
        return json({ ok: false, error: "bad form" }, 400);
      }
      const file = form.get("file");
      if (!file || typeof file === "string") return json({ ok: false, error: "no file" }, 400);

      const buf = await file.arrayBuffer();
      if (buf.byteLength > 24 * 1024 * 1024) {
        return json({ ok: false, error: "file too large (max 24MB per KV value)" }, 413);
      }

      const device = safe(form.get("device") || "unknown");
      const kind = safe(form.get("kind") || "drop");
      const name = safe(file.name || "blob");
      const key = `${kind}/${device}/${Date.now()}_${name}`;

      await env.KV.put(key, buf, {
        metadata: {
          size: buf.byteLength,
          type: file.type || "application/octet-stream",
          uploaded: Date.now(),
        },
      });

      return json({ ok: true, key, size: buf.byteLength });
    }

    // 列表
    if (url.pathname === "/list") {
      const prefix = url.searchParams.get("prefix") || "";
      const listed = await env.KV.list({ prefix, limit: 1000 });
      const objects = listed.keys.map((k) => ({
        key: k.name,
        size: (k.metadata && k.metadata.size) || 0,
        uploaded: (k.metadata && k.metadata.uploaded) || 0,
      }));
      return json({ ok: true, objects, truncated: listed.list_complete === false });
    }

    // 读文件
    if (url.pathname === "/file") {
      const key = url.searchParams.get("key");
      if (!key) return json({ ok: false, error: "no key" }, 400);
      const meta = await env.KV.getWithMetadata(key, { type: "arrayBuffer" });
      if (!meta || !meta.value) return json({ ok: false, error: "not found" }, 404);
      const type = (meta.metadata && meta.metadata.type) || "application/octet-stream";
      return new Response(meta.value, {
        headers: { ...CORS, "Content-Type": type, "Cache-Control": "private, max-age=3600" },
      });
    }

    // 删除
    if (url.pathname === "/delete" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: "bad json" }, 400);
      }
      const keys = Array.isArray(body.keys) ? body.keys.slice(0, 500) : [];
      if (!keys.length) return json({ ok: false, error: "no keys" }, 400);
      await Promise.all(keys.map((k) => env.KV.delete(k)));
      return json({ ok: true, deleted: keys.length });
    }

    return json({ ok: true, service: "drop-kv", endpoints: ["/upload", "/list", "/file", "/delete", "/healthz"] });
  },
};
