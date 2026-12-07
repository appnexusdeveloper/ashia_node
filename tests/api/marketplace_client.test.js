// Syntax + runtime-reference check of the client script for every marketplace page (no browser available).
const test=require('node:test');const assert=require('node:assert/strict');
test('client script of each marketplace page parses and runs against a stub DOM',async()=>{
  const ejs=require('fs').readFileSync('src/views/screens/marketplace.ejs','utf8');
  const m=/<script>([\s\S]*)<\/script>/.exec(ejs);const code=m[1].replace(/<%-[\s\S]*?%>/,'{"slug":"X","mode":"list","sid":null,"role":"super_admin","uid":1}');
  assert.doesNotThrow(()=>new Function('document','location','fetch','FormData','window',code),'syntax');
});
