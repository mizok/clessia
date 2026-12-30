const mod = await import('./src/index.ts');
const app = mod.default ?? mod.app;
const doc = app.getOpenAPIDocument({ openapi: '3.0.0', info: { title: 'x', version: '0' } });
const out = {};
for (const [path, item] of Object.entries(doc.paths ?? {})) {
  const p = (item.get?.parameters ?? []).filter((x) => x.in === 'query').map((x) => x.name);
  if (p.length > 0) out[path] = p;
}
console.log(JSON.stringify(out));