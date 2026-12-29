import {mkdirSync,readdirSync,readFileSync,writeFileSync,statSync,copyFileSync} from 'node:fs'
import {extname} from 'node:path'
const mime={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff2':'font/woff2','.jpg':'image/jpeg'}
const assets={}
for(const path of readdirSync('public',{recursive:true}).sort()){
 const file='public/'+path,ext=extname(path)
 if(!statSync(file).isFile()||!mime[ext])continue
 const bytes=readFileSync(file),bin=!mime[ext].startsWith('text/')
 const type=bytes[0]===255?'image/jpeg':bytes[0]===137?'image/png':mime[ext]
 assets['/'+path.replaceAll('\\','/')]=[type,bytes.toString(bin?'base64':'utf8'),bin]
}
for(const media of ['hero.webp','wordmark.svg','test.jpg','system.webp','body.woff2','display.woff2'])
 if(!assets['/media/'+media])throw Error('Missing original media. Run python3 tools/media.py first.')
mkdirSync('dist/src',{recursive:true});mkdirSync('dist/public',{recursive:true})
for(const f of ['src/index.js','src/api.js','src/email.js','public/quiz.js'])copyFileSync(f,'dist/'+f)
writeFileSync('dist/src/assets.js','export default '+JSON.stringify(assets)+';\n')
console.log('Built',Object.keys(assets).length,'static resources and 4 ES modules')
