import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const isolated=read('src/scanner-bridge.js');
const calls=[],posts=[];
let channel='permission';
const window={ScannerEntry:{channel:()=>channel,post:(...args)=>{posts.push(args);return args[2]?'posted':'unconfirmed';}}};
vm.runInNewContext(isolated,{window,fetch:async(path,options)=>{
  calls.push({path,options});return {status:200,headers:[['content-type','application/json']],text:async()=>'{"status":"ok"}'};
}});
const bridge=window.NobitexNativeBridge;
assert.ok(Object.isFrozen(bridge)&&bridge.isAndroid&&bridge.serviceOwned);
assert.ok((await bridge.getBackgroundMonitorStatus()).active);
for(const name of ['manualSpot','signedWalletRequest','secureGet','secureSet','exitMonitor','startBackgroundMonitor'])assert.equal(bridge[name],undefined);
const notifications=window.Capacitor.Plugins.LocalNotifications;
assert.equal(notifications.requestPermissions,undefined);
assert.equal((await notifications.checkPermissions()).display,'denied');
channel='enabled';assert.equal((await notifications.checkPermissions()).display,'granted');
const stats='/market/stats?dstCurrency=usdt';
const history='/market/udf/history?symbol=BTCUSDT&resolution=';
const paths=[stats];
for(const res of ['1','5','15','60','240','D'])for(const range of ['countback=500','from=1780000000'])paths.push(history+res+'&'+range+'&to=1780200000');
for(const path of paths){
  const reply=await bridge.nobitexMarket(path,14000);
  assert.equal(JSON.parse(reply.data).status,'ok');
  const request=calls.at(-1);assert.equal(request.path,path);
  const opt=request.options;assert.equal(opt.method??'GET','GET');assert.equal(opt.credentials,'omit');
  assert.equal(opt.redirect,'error');assert.deepEqual(Object.keys(opt.headers),['X-Scanner-Timeout']);
}
for(const path of ['https://example.invalid'+stats,'/users/wallets/list','/market/orders/add',stats+'&extra=x',history+'3&countback=500&to=1','/market/stats?dstCurrency=rls'])await assert.rejects(bridge.nobitexMarket(path),/Invalid public path/);
assert.equal(calls.length,paths.length);
const candidate={symbol:'BTCUSDT',tag:'BTCUSDT:1870000000'};
assert.equal((await bridge.notifyEntry({...candidate,confirmed:'true'})).status,'unconfirmed');
assert.equal((await bridge.notifyEntry({...candidate,confirmed:true})).status,'posted');
assert.deepEqual(posts.map(p=>p[2]),[false,true]);
const service=read('native/android/MarketMonitorService.java'),plugin=read('native/android/NobitexNativePlugin.java');
const scanner=read('native/android/BackgroundScanner.java'),prepare=read('scripts/prepare-android.mjs');
const stop=service.slice(service.indexOf('public static void endSession'),service.indexOf('private boolean recoveryQueued'));
assert.match(stop,/KEY_USER_STOPPED, true[\s\S]*KEY_ACTIVE, false[\s\S]*\.commit\(\)[\s\S]*service\.shutdown\(\)[\s\S]*context\.stopService/);
assert.match(service,/if \(!requested\(this\)[\s\S]*?return START_NOT_STICKY/);
assert.match(service,/engine\.get\(\) != null \|\| !requested\(this\)\) return;[\s\S]*?new BackgroundScanner/);
assert.match(service,/void attachEngine[\s\S]*?service\.discardFallback\(\);[\s\S]*?new WeakReference<>\(view\)/);
assert.match(plugin,/void handleOnResume\(\)[\s\S]*?installRendererRecovery\(\);[\s\S]*?MarketMonitorService\.beginSession/);
assert.match(plugin,/MarketMonitorService\.endSession[^;]+;\s*activity\.finishAndRemoveTask\(\)/);
assert.match(prepare,/android:stopWithTask="false"/);
assert.match(scanner,/!"GET"\.equals\(request\.getMethod\(\)\)/);
assert.match(scanner,/MARKET\.matcher\(path\).matches\(\)/);
assert.match(scanner,/setInstanceFollowRedirects\(false\)/);
assert.doesNotMatch(scanner,/signedWallet|manualSpot|secureGet|addJavascriptInterface\(new NobitexNativePlugin/);
assert.match(service,/if \(!confirmed \|\| symbol == null/);
console.log('7.9.30 isolated bridge passed: public GET routes, permission status, boolean confirmation and no account or exit API. Java lifecycle and allowlist checked statically.');

// 8.0.1: advisory public market context and scanner isolation
{
const nativeBridgeSource=read('src/native-bridge.js');
const scannerBridgeSource=read('src/scanner-bridge.js');
const backgroundSource=read('native/android/BackgroundScanner.java');
const appSource=read('web/app.js');
const htmlSource=read('web/mobile-index.html');
const buildSource=read('scripts/build-web.mjs');
assert.match(nativeBridgeSource,/resolution=\(\?:1\|5\|15\|60\|240\|D\)/);
assert.match(scannerBridgeSource,/resolution=\(\?:1\|5\|15\|60\|240\|D\)/);
assert.match(backgroundSource,/resolution=\(\?:1\|5\|15\|60\|240\|D\)/);
assert.match(htmlSource,/multi-source\.js[\s\S]*?app\.js/);
assert.match(buildSource,/multi-source\.js/);
assert.match(buildSource,/nobitex-account\|multi-source\|pwa-register/);

const multiSourceSource=read('web/multi-source.js');
const multiNow=Date.now();
const multiMarkets={success:true,result:{symbols:{
  BTCUSDT:{symbol:'BTCUSDT',stats:{bidPrice:'99',askPrice:'101',lastPrice:'100','24h_quoteVolume':'100000','24h_volume':'1000','24h_ch':2,bidVolume:'20',askVolume:'10',lastTradeSide:'BUY'}},
  ETHUSDT:{symbol:'ETHUSDT',stats:{bidPrice:'49',askPrice:'51',lastPrice:'50','24h_quoteVolume':'50000','24h_volume':'1000','24h_ch':1,bidVolume:'5',askVolume:'6'}},
  BTCIRT:{symbol:'BTCIRT',stats:{bidPrice:'1',askPrice:'2',lastPrice:'1.5'}}
}}};
const multiTrades=Array.from({length:6},(_,i)=>({price:'100',quantity:'0.1',isBuyOrder:i%2===0,timestamp:new Date(multiNow-(5-i)*1000).toISOString()}));
const multiPaths=[];
let multiTradeRows=multiTrades;
const multiFetch=async url=>{
  const parsed=new URL(url);multiPaths.push(parsed.pathname+parsed.search);let payload;
  if(parsed.pathname==='/v1/markets')payload=multiMarkets;
  else if(parsed.pathname==='/v1/depth')payload={success:true,result:{ask:[{price:'101',quantity:'2',sum:'202'},{price:'102',quantity:'1',sum:'102'}],bid:[{price:'99',quantity:'3',sum:'297'},{price:'98',quantity:'1',sum:'98'}]}};
  else if(parsed.pathname==='/v1/trades')payload={success:true,result:{latestTrades:multiTradeRows}};
  else throw Error('Unexpected Wallex route '+parsed.pathname);
  return {ok:true,status:200,headers:{get:()=>null},text:async()=>JSON.stringify(payload)};
};
const multiWindow={dispatchEvent(){},NobitexNativeBridge:{isAndroid:false,serviceOwned:false}};
const multiContext=vm.createContext({window:multiWindow,fetch:multiFetch,URL,AbortController,CustomEvent:class{},Date,Map,Set,Promise,Math,Number,String,Array,Object,Error,setTimeout,clearTimeout});
vm.runInContext(multiSourceSource,multiContext);
const multiApi=multiWindow.NobitexMultiSource;
assert.ok(multiApi);
assert.equal(multiApi.__test.normalizeMarkets(multiMarkets).size,2);
const multiBook=multiApi.__test.normalizeBook({success:true,result:{ask:[{price:'101',quantity:'2'}],bid:[{price:'99',quantity:'3'}]}},multiNow);
assert.equal(multiBook.bestBid,99);assert.equal(multiBook.bestAsk,101);assert.ok(multiBook.imbalance>0);
const multiTape=multiApi.__test.normalizeTrades({success:true,result:{latestTrades:multiTrades}},multiNow);
assert.equal(multiTape.count,6);assert.equal(multiTape.fresh,true);assert.ok(multiTape.buyShare>0.4&&multiTape.buyShare<0.6);
const multiResult=await multiApi.pollSymbols(['BTCUSDT','BTCUSDT','ETHUSDT']);
assert.equal(multiResult.polled,2);
assert.ok(multiPaths.includes('/v1/markets'));
assert.ok(multiPaths.includes('/v1/depth?symbol=BTCUSDT'));
assert.ok(multiPaths.includes('/v1/trades?symbol=BTCUSDT'));
const multiSnapshot=multiApi.get('BTCUSDT',99);
assert.equal(multiSnapshot.status,'fresh');
assert.equal(multiSnapshot.priceDifferencePct,(100/99-1)*100);
assert.equal(multiApi.report().marketsCount,2);
multiTradeRows=Array.from({length:3},(_,i)=>({price:'100',quantity:'0.1',isBuyOrder:true,timestamp:new Date(multiNow-25000-i*1000).toISOString()}));
await multiApi.pollSymbol('ETHUSDT',true);
assert.equal(multiApi.get('ETHUSDT',50).status,'partial');
assert.equal(multiApi.get('ETHUSDT',50).isFresh,false);
assert.equal(multiApi.get('ETHUSDT',50).priceDifferencePct,null);
assert.equal(multiApi.report(()=>99).symbols.find(x=>x.symbol==='BTCUSDT').priceDifferencePct,multiSnapshot.priceDifferencePct);
const label=appSource.slice(appSource.indexOf('function tradeFlowLabel('),appSource.indexOf('async function ingestLiveCandle('));
const display=vm.runInNewContext(label+"\ntradeFlowLabel('BTCUSDT')",{window:multiWindow,live:{tradeTape:new Map()},coinBySym:new Map([['BTCUSDT',{price:99}]]),formatPrice:String});
assert.match(display,/1\.01٪/);
assert.match(appSource,/format:'nobitex-v8-diagnostics'.*appVersion:'8\.0\.1'/);
assert.match(read('native/android/MarketMonitorService.java'),/1m\|5m\|15m/);
assert.throws(()=>multiApi.__test.normalizeBook({bid:[{price:101,quantity:1}],ask:[{price:99,quantity:1}]}));
multiContext.Date=class extends Date{static now(){return multiNow+16000}};
assert.equal(multiApi.report().freshSymbols,0);
assert.equal(multiApi.get('BTCUSDT',99).priceDifferencePct,null);
let calls=0;
multiContext.fetch=async()=>{calls++;return {ok:false,status:429,headers:{get:()=> '60'},text:async()=>'<html>'}};
multiWindow.NobitexNativeBridge.serviceOwned=true;
assert.equal((await multiApi.pollSymbols(['BTCUSDT'],{forceMarkets:true})).skipped,'isolated-background-mode');
assert.equal(calls,0);
multiWindow.NobitexNativeBridge.serviceOwned=false;
await multiApi.pollSymbols(['BTCUSDT'],{forceMarkets:true});
assert.equal((await multiApi.pollSymbols(['BTCUSDT'])).skipped,'cooldown');
assert.equal(calls,1);
assert.ok(multiApi.report().cooldownUntil>=multiContext.Date.now()+60000);
console.log('8.0.1: Wallex normalization, UI gap, diagnostics, stale data, isolation, 429 cooldown and 1m routes passed.');
}
