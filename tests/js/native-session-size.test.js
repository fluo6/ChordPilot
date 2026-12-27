const test=require('node:test'),assert=require('node:assert/strict');
const {encodeNativeSession,NATIVE_SESSION_LIMIT_BYTES}=require('../../src/runtime/session-schema');
const fixture={app:'ChordPilot',version:1,chart:{title:'Unicode 验证 ♯',bars:[{start:0,chord:'C♯m',notes:'测试'}]}};
test('normal native sessions remain pretty printed and legacy supported',()=>{
 assert.equal(encodeNativeSession(fixture),JSON.stringify(fixture,null,2));
 const legacy={chart:{bars:[{}]}};
 assert.equal(encodeNativeSession(legacy),JSON.stringify(legacy,null,2));
 assert.equal(NATIVE_SESSION_LIMIT_BYTES,96*1024*1024);
});
test('compact native JSON at the byte budget preserves every value and Unicode character',()=>{
 const compact=JSON.stringify(fixture),limit=Buffer.byteLength(compact,'utf8');
 assert.ok(Buffer.byteLength(JSON.stringify(fixture,null,2),'utf8')>limit);
 assert.equal(encodeNativeSession(fixture,limit),compact);
 assert.deepEqual(JSON.parse(encodeNativeSession(fixture,limit)),fixture);
 assert.throws(()=>encodeNativeSession(fixture,limit-1),/exceeds the 96 MiB limit/);
});
