import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';

const root=new URL('../',import.meta.url);
const languages=['README.md','docs/readme/README.zh-TW.md','docs/readme/README.en.md','docs/readme/README.ja.md','docs/readme/README.ko.md'];

function check(file) {
  const base=new URL(file,root);
  const doc=readFileSync(base,'utf8');
  const links=[];
  for (const [,url] of doc.matchAll(/(?:href="|src="|\]\()([^")]+)/g)) {
    if (/^https?:/.test(url)) continue;
    const [path,fragment]=url.split('#');
    const target=path ? new URL(path,base) : base;
    links.push(target.href);
    assert(existsSync(target),file+' -> '+url);
    if (!fragment) continue;
    const slugs=[...readFileSync(target,'utf8').matchAll(/^#+ (.*)$/gm)].map(m=>m[1].trim().toLowerCase().replaceAll(' ','-'));
    assert(slugs.includes(fragment),file+' -> '+url);
  }
  return links;
}

test('all README languages link to each other, existing assets and valid sections',()=>{
  for (const file of languages) {
    const links=check(file);
    for (const other of languages) if (file!==other) assert(links.includes(new URL(other,root).href),file+' -> '+other);
  }
  check('docs/deployment.md');
});
