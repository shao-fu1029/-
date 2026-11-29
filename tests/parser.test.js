// 營養標示解析器測試：在專案根目錄執行  node tests/parser.test.js
const assert=require('assert');
const {parseLabel}=require('../label-parser.js');
const L=t=>t.split('\n').map(x=>({text:x,conf:90}));
const cases=[
 ['標準雙欄',`每一份量 30 公克\n本包裝含 2 份\n每份 每100公克\n碳水化合物 20.0 公克 66.7 公克\n糖 6.0 公克 20.0 公克`,{b:'serving',c:20,cc:'match',s:6,sc:'match'}],
 ['欄位對調',`每一份量 30 公克\n本包裝含 2 份\n每100公克 每份\n碳水化合物 66.7 公克 20.0 公克\n糖 20.0 公克 6.0 公克`,{b:'serving',c:20,cc:'swapped',s:6,sc:'swapped'}],
 ['兩欄不一致(OCR讀錯)',`每一份量 30 公克\n每份 每100公克\n碳水化合物 28.0 公克 66.7 公克\n糖 6 公克 20 公克`,{b:'serving',c:28,cc:'mismatch',s:6,sc:'match'}],
 ['整數進位',`每一份量 25 公克\n每份 每100公克\n碳水化合物 3 公克 12.4 公克`,{b:'serving',c:3,cc:'match'}],
 ['飲料mL',`每一份量 250 毫升\n本包裝含 1 份\n每份 每100毫升\n碳水化合物 27.5 公克 11.0 公克\n糖 27.5 公克 11.0 公克`,{b:'serving',c:27.5,cc:'match',s:27.5,sc:'match'}],
 ['份量100g(兩欄相同)',`每一份量 100 公克\n每份 每100公克\n碳水化合物 50 公克 50 公克`,{b:'serving',c:50,cc:'match'}],
 ['每日參考值%欄(無法驗證)',`每一份量 30 公克\n本包裝含 2 份\n每份 每日參考值百分比\n碳水化合物 20 公克 7%\n糖 6 公克`,{b:'serving',c:20,cc:null,s:6,sc:null}],
 ['只有每100',`每100公克\n碳水化合物 60 公克\n糖 30 公克`,{b:'100g',c:60,cc:null}],
 ['OCR拆字',`每一份量 30 公克\n每份 每100公克\n碳 水 化 合 物 20.0 公克 66.7 公克`,{b:'serving',c:20,cc:'match'}],
 ['成分出現糖字',`每一份量 30 公克\n本包裝含 2 份\n每份\n成分:糖、小麥粉\n碳水化合物 20 公克\n糖 6 公克`,{b:'serving',c:20,s:6}],
 ['全形數字',`每一份量 ３０ 公克\n每份 每100公克\n碳水化合物 ２０．０ 公克 ６６．７ 公克`,{b:'serving',c:20,cc:'match'}],
];
let pass=0;
for(const [name,txt,exp] of cases){
  const r=parseLabel(L(txt));
  const got={b:r.basis,c:r.carbs&&r.carbs.value,cc:r.carbs?r.carbs.check:undefined,s:r.sugar&&r.sugar.value,sc:r.sugar?r.sugar.check:undefined};
  try{ for(const k of Object.keys(exp)) assert.deepStrictEqual(got[k],exp[k],k); pass++; console.log('✓',name);}
  catch(e){console.log('✗',name,JSON.stringify(got),e.message);}
}
console.log(pass+'/'+cases.length);
process.exit(pass===cases.length?0:1);
