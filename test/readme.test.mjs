import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('all README languages link to each other, existing assets and valid sections',()=>{
  const files=['README.md','README.zh-TW.md','README.en.md','README.ja.md','README.ko.md'];
  const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
  for (const file of files) {
    const doc=read(file);
    for (const other of files) if (file!==other) assert(doc.includes('href="'+other+'"'),file+' -> '+other);
    for (const [,url] of doc.matchAll(/(?:href="|src="|\]\()([^")]+)/g)) {
      if (/^https?:/.test(url)) continue;
      const [path,fragment]=url.split('#');
      const target=read(path || file);
      if (!fragment) continue;
      const slugs=[...target.matchAll(/^#+ (.*)$/gm)].map(m=>m[1].trim().toLowerCase().replaceAll(' ','-'));
      assert(slugs.includes(fragment),file+' -> '+url);
    }
  }
});
