'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const service = require('../src/services/grokExplanation');
const { createExplanationService, ExplanationError } = service;
const mlService = require('../src/services/riasec27Service');
const answers = [5,5,2,5,5,1,1,2,4,2,1,2,5,2,2,4,4,1,3,5,2,2,4,2,4,5,4];
let ml;
let owner={userId:"synthetic-A",sessionId:"synthetic-session-A"};
let sessionCookie;
const fetch=(url,options={})=>globalThis.fetch(url,{...options,headers:{...(sessionCookie?{Cookie:sessionCookie}:{}),...options.headers}});
const config = () => ({provider:'groq',apiKey:'gsk_synthetic-test-key',model:'configured-test-model'});
function outputFor(context) {
    return {explanations:context.majors.map(m=>({major_id:m.major_id,rank:m.rank,evidence_domains:['E','S'],
        reason:'Hồ sơ tham chiếu được đối chiếu với sở thích đã tổng hợp; chưa đủ thông tin để giải thích một nguyên nhân cụ thể.',
        explore:'Bạn có thể tìm hiểu nhiệm vụ của nghề đại diện và trao đổi với người tư vấn.'
    })),limitations:'Kết quả định hướng nghiên cứu, chưa được kiểm chứng và không thay thế tư vấn hướng nghiệp.'};
}
function responseFor(output) {
    if(output && Array.isArray(output.explanations)){
        const wire={};if(output.limitations!==outputFor({majors:[]}).limitations)wire.limitations=output.limitations;
        for(const [i,e]of output.explanations.entries()){
            const {major_id,rank,...text}=e;
            if(major_id!==ml.top3[i]?.major_id||rank!==ml.top3[i]?.rank)text.major_id=major_id;
            wire['rank'+(i+1)]=text;
        }
        for(const k of Object.keys(output))if(!['explanations','limitations'].includes(k))wire[k]=output[k];
        output=wire;
    }
    return new Response(JSON.stringify({object:'chat.completion',model:'configured-test-model',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(output)}}]}),{status:200});
}
function fakeProvider(capture=[], transform=value=>value) {
    return async (url,options)=>{const body=JSON.parse(options.body);const context=JSON.parse(body.messages[1].content);capture.push({url,options,body,context});return responseFor(transform(outputFor(context)));};
}
before(async()=>{process.env.NODE_ENV='development';process.env.LABANAI_RIASEC27_PREVIEW='true';ml=(await mlService.evaluateProfile(answers)).ml_ranking;assert.equal(ml.status,'SUCCESS');});

test('explanation: only actual SUCCESS READY results get an expiring context',()=>{
    const s=createExplanationService();
    assert.equal(s.mintContext(owner,{status:'ABSTAIN_FLAT_PROFILE',top3:[]}),null);
    assert.equal(s.mintContext(owner,{status:'TIED_BOUNDARY',top3:[]}),null);
    const invalid=structuredClone(ml);invalid.top3[0].major_id='OUTSIDE_POOL';
    assert.throws(()=>s.mintContext(owner,invalid),ExplanationError);
    assert.equal(typeof s.mintContext(owner,ml),'string');
});
test('explanation: no configured key/model returns AI_NOT_CONFIGURED without provider fetch',async()=>{
    const s=createExplanationService({config:()=>({provider:'groq'}),fetchImpl:()=>{throw new Error('Must not call provider');}});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='AI_NOT_CONFIGURED');
});
test('explanation: explicit consent required; extra raw answers and arbitrary majors rejected',async()=>{
    const s=createExplanationService({config,fetchImpl:()=>{throw new Error('Must not call provider');}}),token=s.mintContext(owner,ml);
    for(const body of [{context_token:token,consent:false},{context_token:token},{context_token:token,consent:true,answers},{context_token:token,consent:true,top3:ml.top3}])
        await assert.rejects(s.explain(owner,body),e=>e.code==='INVALID_EXPLANATION_INPUT');
});
test('explanation: forged token cannot replace the ranked majors',async()=>{
    const s=createExplanationService({config,fetchImpl:fakeProvider()}),token=s.mintContext(owner,ml);
    const [id,sig]=token.split('.');
    const forged=(id[0]==='a'?'b':'a')+id.slice(1)+'.'+sig;
    await assert.rejects(s.explain(owner,{context_token:forged,consent:true}),e=>e.code==='INVALID_CONTEXT');
});
test('explanation: context expires after ten minutes and cannot survive a signing-key restart',async()=>{
    let time=1000000;const s=createExplanationService({now:()=>time,config,fetchImpl:fakeProvider()}),token=s.mintContext(owner,ml);
    time+=600001;
    await assert.rejects(s.explain(owner,{context_token:token,consent:true}),e=>e.code==='CONTEXT_EXPIRED');
    await assert.rejects(createExplanationService({config}).explain(owner,{context_token:token,consent:true}),e=>e.code==='INVALID_CONTEXT');
});

test('grok module: compatibility import resolves to the same singleton',()=>{
    assert.equal(require('../src/services/riasec27ExplanationService'),service);
});
test('grok module: bounded RAM contexts evict oldest, retain no raw answers and are immutable',()=>{
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const store=createContextStore({maxContexts:2});
    const first=store.mintContext(owner,ml),second=store.mintContext(owner,ml),third=store.mintContext(owner,ml);
    assert.deepEqual(store.stats(),{count:2,capacity:2,ttlMs:600000});
    assert.throws(()=>store.verifyContext(owner,first),e=>e.code==='CONTEXT_EXPIRED');
    const context=store.verifyContext(owner,second);
    assert.ok(Object.isFrozen(context)&&Object.isFrozen(context.majors[0]));
    assert.ok(!Object.hasOwn(context,'answers'));
    assert.throws(()=>{context.majors[0].rank=9;},TypeError);
    assert.ok(store.verifyContext(owner,third));store.clear();assert.equal(store.stats().count,0);
});
test('grok module: expired contexts are removed by timer without another request',async()=>{
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const store=createContextStore({ttlMs:10,now:()=>1000}),token=store.mintContext(owner,ml);
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(store.stats().count,0);
    assert.throws(()=>store.verifyContext(owner,token),e=>e.code==='CONTEXT_EXPIRED');
});
test('Groq: xAI keys and incomplete configuration are rejected without provider calls',async()=>{
    for(const settings of [{...config(),apiKey:'xai_synthetic'},{...config(),model:''},{...config(),apiKey:'bad key'}]){
        const s=createExplanationService({config:()=>settings,fetchImpl:()=>{throw Error('Must not fetch');}});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='AI_NOT_CONFIGURED');
    }
});
test('grok module: changed major id or rank is rejected at its exact array position',async()=>{
    for(const change of [out=>{out.explanations[1].major_id='FAKE';return out;},out=>{out.explanations[1].rank=99;return out;}]){
        const s=createExplanationService({config,fetchImpl:fakeProvider([],change)});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_RANKING_MISMATCH');
    }
});
test('grok module: schema locks each major id and rank and requires exactly three entries',()=>{
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const {buildGroqRequest}=require('../src/services/grokExplanation/explanationPrompt');
    const {responseSchema}=require('../src/services/grokExplanation/explanationValidator');
    const store=createContextStore(),context=store.verifyContext(owner,store.mintContext(owner,ml));
    const schema=responseSchema(context.majors),request=buildGroqRequest(context,'configured-test-model');
    assert.ok(request.messages[0].content.includes(JSON.stringify(request.response_format.json_schema.schema)));
    const array=schema.properties.explanations;
    assert.equal(array.minItems,3);assert.equal(array.maxItems,3);
    assert.deepEqual(array.prefixItems.map(e=>[e.properties.major_id.const,e.properties.rank.const]),ml.top3.map(m=>[m.major_id,m.rank]));
    store.clear();
});
test('grok module: grade/admission claims or missing research limitation are rejected',async()=>{
    for(const change of [out=>{out.explanations[0].reason='Điểm học tập của bạn đạt 9 và khả năng trúng tuyển rất cao.';return out;},out=>({...out,limitations:'Bạn có thể chọn ngay một trong ba ngành này.'})]){
        const s=createExplanationService({config,fetchImpl:fakeProvider([],change)});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>['PROVIDER_UNSAFE_RESPONSE','PROVIDER_INVALID_RESPONSE'].includes(e.code));
    }
});
test('grok module: a context expiring during provider request cannot display a response',async()=>{
    let time=1000;
    const s=createExplanationService({now:()=>time,contextTtlMs:100,config,fetchImpl:async(url,options)=>{
        const context=JSON.parse(JSON.parse(options.body).messages[1].content);time+=101;return responseFor(outputFor(context));
    }});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='CONTEXT_EXPIRED');
});
test('grok module: direct service access also fails closed outside development preview',async()=>{
    const old=process.env.NODE_ENV;
    try{
        process.env.NODE_ENV='production';
        const s=createExplanationService({config,fetchImpl:()=>{throw Error('Must not fetch');}});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='AI_PREVIEW_DISABLED');
    }finally{process.env.NODE_ENV=old;}
});
test('Groq: sends minimal aggregate context to Chat Completions with JSON mode, no storage or key in body',async()=>{
    const calls=[],s=createExplanationService({config,fetchImpl:fakeProvider(calls)});
    const result=await s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true});
    assert.equal(calls.length,1);assert.equal(calls[0].url,'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(calls[0].body.model,'configured-test-model');assert.equal(Object.hasOwn(calls[0].body,'store'),false);
    assert.equal(calls[0].body.response_format.type,'json_schema');assert.equal(calls[0].options.redirect,'error');
    assert.equal(calls[0].options.headers.Authorization,'Bearer gsk_synthetic-test-key');
    assert.equal(calls[0].body.stream,false);assert.equal(calls[0].body.n,1);assert.equal(result.provider,'groq');
    assert.ok(!JSON.stringify(calls[0].body).includes(config().apiKey));
    assert.deepEqual(Object.keys(calls[0].context).sort(),['domain_names_vi','highest_standardized_domains','majors','p2_standardized_profile','research_status','survey_domain_means']);
    assert.deepEqual(calls[0].context.p2_standardized_profile,ml.standardized_vector);
    assert.deepEqual(calls[0].context.survey_domain_means,ml.domain_means);
    assert.equal(calls[0].context.majors.length,3);
    for(const key of ['answers','participant_id','email','phone','ml_probabilities','user','safety_identifier'])assert.ok(!Object.hasOwn(calls[0].context,key)&&!Object.hasOwn(calls[0].body,key));
    assert.deepEqual(result.explanations.map(m=>m.major_id),ml.top3.map(m=>m.major_id));
    assert.ok(!JSON.stringify(result).includes('synthetic-test-key'));
});

test('explanation: readable explanation retains actual survey aggregates, occupation identity and Pearson',async()=>{
    const s=createExplanationService({config,fetchImpl:fakeProvider()});const result=await s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true});
    for(const [i,item] of result.explanations.entries()){
        for(const d of ['E','S'])assert.ok(item.reason.includes(ml.domain_means[d].toFixed(2)+'/5'));
        assert.ok(item.reason.includes(ml.top3[i].pearson_r.toFixed(2)));
        assert.ok(item.reason.includes(ml.top3[i].soc_code));assert.ok(item.reason.includes(ml.top3[i].moet_code));
        assert.ok(!Object.hasOwn(item,'evidence_domains'));
    }
    for(const domains of [['E','E'],['X','S'],['E'],['R','I','A','S']]){
        const bad=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].evidence_domains=domains;return out;})});
        await assert.rejects(bad.explain(owner,{context_token:bad.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_INVALID_RESPONSE');
    }
});

test('explanation: three relevant dimensions are allowed, arbitrary suitability bands are rejected',async()=>{
    const good=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].evidence_domains=['A','C','S'];return out;})});
    const result=await good.explain(owner,{context_token:good.mintContext(owner,ml),consent:true});
    for(const d of ['A','C','S'])assert.ok(result.explanations[0].reason.includes(ml.domain_means[d].toFixed(2)+'/5'));
    const bad=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].reason='Pearson cho thấy mức độ phù hợp trung bình với ngành này.';return out;})});
    await assert.rejects(bad.explain(owner,{context_token:bad.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE');
});

test('explanation: an interest survey cannot be used to assert management ability',async()=>{
    const s=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].reason='Hồ sơ phù hợp với năng lực quản lý, phân tích và lãnh đạo.';return out;})});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE');
});
test('explanation: reversed provider ranking is rejected rather than silently reordered',async()=>{
    const s=createExplanationService({config,fetchImpl:fakeProvider([],out=>({...out,explanations:out.explanations.reverse()}))});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_RANKING_MISMATCH');
});
test('explanation: additional fourth major and ranking fields rejected',async()=>{
    for(const change of [out=>({...out,explanations:[...out.explanations,{major_id:'FOURTH_MAJOR',rank:4,reason:'invalid',explore:'invalid'}]}),out=>({...out,ranking:[]})]){
        const s=createExplanationService({config,fetchImpl:fakeProvider([],change)});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_INVALID_RESPONSE');
    }
});
test('explanation: unsafe HTML, percentage claims and invented abilities rejected',async()=>{
    for(const text of ['<script>alert(1)</script>','Mức phù hợp 90% với ngành này.','Bạn có năng lực đặc biệt và chắc chắn phù hợp.']){
        const s=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].reason=text;return out;})});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE');
    }
});
test('explanation: unknown provider is not configured and does not create an arbitrary external endpoint',async()=>{
    const s=createExplanationService({config:()=>({provider:'arbitrary',apiKey:'test',model:'test'}),fetchImpl:()=>{throw Error('No fetch');}});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='AI_NOT_CONFIGURED');
});
test('explanation: an upstream response cannot expose the API key even as escaped JSON text',async()=>{
    const s=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.limitations='Do not expose gsk_synthetic-test-key in any response.';return out;})});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE'&&!e.message.includes(config().apiKey));
});
test('explanation: provider errors/quota are safe and never expose upstream contents',async()=>{
    for(const status of [400,401,403,404,429,500]){
        const s=createExplanationService({config,fetchImpl:async()=>new Response('PRIVATE_PROVIDER_CONTENT',{status})});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>!e.message.includes('PRIVATE')&&e.code.startsWith('PROVIDER_'));
    }
});
test('Groq: Retry-After seconds/date/default suppress requests without automatic retries',async()=>{
    for(const [header,delay] of [['2',2000],['Thu, 01 Jan 1970 00:17:00 GMT',20000],[null,60000],['invalid-header',60000]]){
        let time=1000000,calls=0;
        const s=createExplanationService({now:()=>time,config,fetchImpl:async(url,options)=>{
            calls++;
            if(calls===1)return new Response('PRIVATE_QUOTA_DETAIL',{status:429,headers:header===null?{}:{'Retry-After':header}});
            return responseFor(outputFor(JSON.parse(JSON.parse(options.body).messages[1].content)));
        }}),body={context_token:s.mintContext(owner,ml),consent:true};
        await assert.rejects(s.explain(owner,body),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT'&&e.status===429&&e.retryAfterSeconds===delay/1000);
        time+=delay-1;
        await assert.rejects(s.explain(owner,body),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT');
        assert.equal(calls,1,'No early call, retry loop, key rotation or provider fallback');
        time+=2;assert.equal((await s.explain(owner,body)).status,'SUCCESS');assert.equal(calls,2);
    }
});
test('Groq 429 headers: only bounded numeric/duration diagnostics, no completion parsing or retry',async t=>{
    const logs=t.mock.method(console,'warn',()=>{});
    const {createGroqClient}=require('../src/services/grokExplanation/groqClient');
    let calls=0;const at=Date.UTC(2026,0,1);
    const headers=new Headers({'retry-after':'2','x-ratelimit-remaining-requests':'0','x-ratelimit-remaining-tokens':'123',
        'x-ratelimit-reset-requests':'2m59.56s','x-ratelimit-reset-tokens':'7.66s','authorization':'PRIVATE_SECRET'});
    const response={status:429,headers};Object.defineProperty(response,'body',{get(){throw Error('429 body must not be parsed');}});
    const client=createGroqClient({now:()=>at,fetchImpl:async()=>{calls++;return response;}});
    await assert.rejects(client.request({majors:ml.top3},config()),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT'&&e.retryAfterSeconds===2);
    await assert.rejects(client.request({majors:ml.top3},config()),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT');assert.equal(calls,1);
    assert.deepEqual(logs.mock.calls[0].arguments[1],{httpStatus:429,code:'PROVIDER_QUOTA_OR_RATE_LIMIT',requestId:'UNAVAILABLE',retryAfterMs:2000,remainingRequests:0,remainingTokens:123,resetRequestsMs:179560,resetTokensMs:7660});
    assert.ok(!JSON.stringify(logs.mock.calls).includes('PRIVATE_'));
    for(const value of ['PRIVATE_SECRET','-1','Infinity','999999999999999999999','<script>','25h']){
        const badHeaders=new Headers(Object.fromEntries(['retry-after','x-ratelimit-remaining-requests','x-ratelimit-remaining-tokens','x-ratelimit-reset-requests','x-ratelimit-reset-tokens'].map(k=>[k,value])));
        const bad=createGroqClient({now:()=>at,fetchImpl:async()=>({status:429,headers:badHeaders})});
        await assert.rejects(bad.request({majors:ml.top3},config()),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT');
        const entry=logs.mock.calls.at(-1).arguments[1];
        for(const key of ['retryAfterMs','remainingRequests','remainingTokens','resetRequestsMs','resetTokensMs'])assert.equal(entry[key],null);
    }
    const dated=createGroqClient({now:()=>at,fetchImpl:async()=>({status:429,headers:new Headers({'retry-after':new Date(at+5000).toUTCString()})})});
    await assert.rejects(dated.request({majors:ml.top3},config()),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT');
    assert.equal(logs.mock.calls.at(-1).arguments[1].retryAfterMs,5000);
});

test('Groq 429 does not poison success cache; recovery requires a later explicit request',async()=>{
    let time=1000000,calls=0;
    const s=createExplanationService({now:()=>time,config,fetchImpl:async(url,options)=>{calls++;if(calls===1)return new Response('NOT_A_COMPLETION',{status:429,headers:{'Retry-After':'2'}});return fakeProvider()(url,options);}});
    const body={context_token:s.mintContext(owner,ml),consent:true};
    await assert.rejects(s.explain(owner,body),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT');
    await assert.rejects(s.explain(owner,body),e=>e.code==='PROVIDER_QUOTA_OR_RATE_LIMIT');assert.equal(calls,1);
    time+=2001;const result=await s.explain(owner,body);assert.equal(result.status,'SUCCESS');assert.equal(calls,2);
    await s.explain(owner,body);assert.equal(calls,2);
});

test('Groq: environment requires GROQ key and explicit model; never falls back to XAI or a retired default',async()=>{
    const names=['AI_EXPLANATION_PROVIDER','GROQ_API_KEY','GROQ_MODEL','XAI_API_KEY'],old=Object.fromEntries(names.map(n=>[n,process.env[n]]));
    try{
        process.env.AI_EXPLANATION_PROVIDER='groq';process.env.XAI_API_KEY='xai_synthetic-not-used';
        delete process.env.GROQ_API_KEY;delete process.env.GROQ_MODEL;
        const missing=createExplanationService({fetchImpl:()=>{throw Error('Must not fetch using XAI');}});
        await assert.rejects(missing.explain(owner,{context_token:missing.mintContext(owner,ml),consent:true}),e=>e.code==='AI_NOT_CONFIGURED');
        process.env.GROQ_API_KEY='gsk_synthetic-env-key';
        const noModel=createExplanationService({fetchImpl:()=>{throw Error('No implicit model');}});
        await assert.rejects(noModel.explain(owner,{context_token:noModel.mintContext(owner,ml),consent:true}),e=>e.code==='AI_NOT_CONFIGURED');
        for(const model of ['org/configured-model']){
            if(model===undefined)delete process.env.GROQ_MODEL;else process.env.GROQ_MODEL=model;
            const calls=[],s=createExplanationService({fetchImpl:fakeProvider(calls)});
            assert.equal((await s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true})).provider,'groq');
            assert.equal(calls[0].body.model,model);
            assert.equal(calls[0].options.headers.Authorization,'Bearer gsk_synthetic-env-key');
        }
        process.env.AI_EXPLANATION_PROVIDER='xai';
        const unsupported=createExplanationService({fetchImpl:()=>{throw Error('Must not switch providers');}});
        await assert.rejects(unsupported.explain(owner,{context_token:unsupported.mintContext(owner,ml),consent:true}),e=>e.code==='AI_NOT_CONFIGURED');
    }finally{for(const name of names)if(old[name]===undefined)delete process.env[name];else process.env[name]=old[name];}
});
test('Groq: rejects truncated, multi-choice, tool/refusal, Responses API and malformed content',async()=>{
    const good={object:'chat.completion',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'{}'}}]};
    const cases=[
        {status:'completed',output:[]},
        {...good,choices:[]}, {...good,choices:[good.choices[0],good.choices[0]]},
        {...good,choices:[{...good.choices[0],finish_reason:'length'}]},
        {...good,choices:[{...good.choices[0],message:{role:'assistant',content:'{}',tool_calls:[{}]}}]},
        {...good,choices:[{...good.choices[0],message:{role:'assistant',content:'{}',refusal:'Refused'}}]},
        {...good,choices:[{...good.choices[0],index:1}]},
        {...good,choices:[{...good.choices[0],message:{role:'user',content:'{}'}}]},
        {...good,choices:[{...good.choices[0],message:{role:'assistant',content:'```json\n{}\n```'}}]}
    ];
    for(const data of cases){
        const s=createExplanationService({config,fetchImpl:async()=>new Response(JSON.stringify(data))});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code.startsWith('PROVIDER_'));
    }
});

test('Groq diagnostics: distinguish envelope, message and JSON failures without logging provider content',async t=>{
    const warnings=t.mock.method(console,'warn',()=>{});
    const {createGroqClient}=require('../src/services/grokExplanation/groqClient');
    const good={object:'chat.completion',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'{}'}}]};
    const cases=[
        ['{private-provider-text','RESPONSE_JSON_PARSE'],
        [JSON.stringify({private:'private-provider-text'}),'CHAT_COMPLETION_ENVELOPE'],
        [JSON.stringify({...good,choices:[{...good.choices[0],finish_reason:'length'}]}),'FINISH_REASON'],
        [JSON.stringify({...good,choices:[{...good.choices[0],message:{role:'user',content:'private-provider-text'}}]}),'ASSISTANT_MESSAGE'],
        [JSON.stringify({...good,choices:[{...good.choices[0],message:{role:'assistant',content:'{private-provider-text'}}]}),'CONTENT_JSON_PARSE']
    ];
    for(const [body,reason] of cases){
        const client=createGroqClient({fetchImpl:async()=>new Response(body)});
        await assert.rejects(client.request({majors:ml.top3},config()),e=>e.validationReason===reason&&!e.message.includes('private-provider-text'));
    }
    assert.equal(warnings.mock.callCount(),cases.length);
    for(const call of warnings.mock.calls){
        assert.deepEqual(Object.keys(call.arguments[1]).sort(),['code','reason']);
        assert.ok(!JSON.stringify(call.arguments).includes('private-provider-text'));
        assert.ok(!JSON.stringify(call.arguments).includes(config().apiKey));
    }
});

test('Groq diagnostics: report schema and field failures while research status remains metadata',()=>{
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const {validateExplanation}=require('../src/services/grokExplanation/explanationValidator');
    const store=createContextStore(),context=structuredClone(store.verifyContext(owner,store.mintContext(owner,ml)));
    context.research_status='RESEARCH_ONLY - TOP3_NOT_VALIDATED';
    assert.equal(validateExplanation(outputFor(context),context).explanations.length,3);
    for(const [mutate,reason] of [
        [out=>{out.extra=true;},'ROOT_SCHEMA'],
        [out=>{delete out.explanations[0].evidence_domains;},'ENTRY_SCHEMA'],
        [out=>{out.explanations[0].rank=99;},'RANK_OR_MAJOR'],
        [out=>{out.explanations[0].evidence_domains=['X','R'];},'EVIDENCE_DOMAINS'],
        [out=>{out.explanations[0].reason='x'.repeat(451);},'REASON_LENGTH'],
        [out=>{out.explanations[0].explore='x'.repeat(351);},'EXPLORE_LENGTH'],
        [out=>{out.limitations='Kết quả đã được kiểm chứng.';},'RESEARCH_LIMITATIONS']
    ]){const out=outputFor(context);mutate(out);assert.throws(()=>validateExplanation(out,context),e=>e.validationReason===reason);}
    store.clear();
});
test('explanation: provider timeout is bounded',async()=>{
    const s=createExplanationService({config,timeoutMs:20,fetchImpl:(_,options)=>new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('aborted'))))});
    await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_TIMEOUT');
});

test('Groq request audit: GPT OSS request uses strict structured outputs without incompatible reasoning parameters',()=>{
    const {buildGroqRequest}=require('../src/services/grokExplanation/explanationPrompt');
    const request=buildGroqRequest({majors:ml.top3},'openai/gpt-oss-20b');
    assert.deepEqual(Object.keys(request).sort(),['max_completion_tokens','messages','model','n','reasoning_effort','response_format','stream','temperature']);
    assert.equal(Object.hasOwn(request,'store'),false);
    assert.equal(request.response_format.type,'json_schema');assert.equal(request.response_format.json_schema.strict,true);assert.equal(request.response_format.json_schema.name,'riasec27_explanation');
    assert.equal(request.n,1);assert.equal(request.stream,false);assert.equal(request.max_completion_tokens,1500);
    assert.equal(request.reasoning_effort,'low');
    for(const key of ['reasoning_format','include_reasoning','json_schema','strict'])assert.equal(Object.hasOwn(request,key),false);
    const {responseSchema}=require('../src/services/grokExplanation/explanationValidator');
    const schema=responseSchema(ml.top3);
    assert.equal(schema.additionalProperties,false);
    assert.deepEqual(schema.required.sort(),Object.keys(schema.properties).sort());
    for(const entry of schema.properties.explanations.prefixItems){assert.equal(entry.additionalProperties,false);assert.deepEqual(entry.required.slice().sort(),Object.keys(entry.properties).sort());}
});

test('Groq strict schema uses documented keywords and retains backend checks for identity and bounds',()=>{
    const {groqOutputSchema,validateExplanation}=require('../src/services/grokExplanation/explanationValidator');
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const store=createContextStore(),context=store.verifyContext(owner,store.mintContext(owner,ml));
    const schema=groqOutputSchema(context.majors);
    function inspect(node){
        for(const key of Object.keys(node))assert.ok(['type','additionalProperties','required','properties','items','enum','anyOf'].includes(key),key);
        if(node.type==='object'){assert.equal(node.additionalProperties,false);assert.deepEqual(node.required.slice().sort(),Object.keys(node.properties).sort());Object.values(node.properties).forEach(inspect);}
        if(node.items)inspect(node.items);if(node.anyOf)node.anyOf.forEach(inspect);
    }
    inspect(schema);
    assert.deepEqual(schema.required,['rank1','rank2','rank3']);
    const accepted=validateExplanation(outputFor(context),context);
    assert.deepEqual(Object.keys(accepted).sort(),['explanations','limitations']);
    for(const [i,item]of accepted.explanations.entries()){assert.deepEqual(Object.keys(item).sort(),['explore','major_id','rank','reason']);assert.ok(item.reason.includes(context.majors[i].soc_code));assert.ok(item.reason.includes(context.majors[i].pearson_r.toFixed(2)));}
    for(const change of [out=>{out.explanations.reverse();},out=>{out.explanations.pop();},out=>{out.explanations[0].pearson_r=0.99;},out=>{out.explanations[0].soc_code='FAKE';},out=>{out.explanations[0].reason='x'.repeat(451);},out=>{out.explanations[0].evidence_domains=['R','R'];}]){
        const out=outputFor(context);change(out);assert.throws(()=>validateExplanation(out,context),ExplanationError);
    }
    store.clear();
});

test('Groq fixed positions bind backend identity and reject provider metadata or unsafe content',()=>{
    const {mapGroqOutput,validateExplanation}=require('../src/services/grokExplanation/explanationValidator');
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const store=createContextStore(),context=store.verifyContext(owner,store.mintContext(owner,ml));
    const wire={};
    outputFor(context).explanations.forEach(({major_id,rank,...text},i)=>{wire['rank'+(i+1)]=text;});
    const mapped=mapGroqOutput(wire,context);
    assert.deepEqual(mapped.explanations.map(e=>[e.major_id,e.rank]),context.majors.map(m=>[m.major_id,m.rank]));
    assert.equal(validateExplanation(mapped,context).explanations.length,3);
    for(const key of ['major_id','rank','pearson_r','soc_code','research_status']){
        const bad=structuredClone(wire);bad.rank1[key]='FORGED';assert.throws(()=>mapGroqOutput(bad,context),ExplanationError);
    }
    for(const mutate of [out=>{delete out.rank2;},out=>{out.rank4=out.rank1;},out=>{out.research_status='VALIDATED';}]){const bad=structuredClone(wire);mutate(bad);assert.throws(()=>mapGroqOutput(bad,context),ExplanationError);}
    for(const mutate of [out=>{out.rank1.evidence_domains=['X'];},out=>{out.rank1.reason='Guaranteed 99% success';},out=>{out.limitations='VALIDATED';}]){const bad=structuredClone(wire);mutate(bad);assert.throws(()=>validateExplanation(mapGroqOutput(bad,context),context),ExplanationError);}
    store.clear();
});

test('Groq limitations: backend notice is validated, immutable by provider and research-only',async()=>{
    const {RESEARCH_STATUS,RESEARCH_LIMITATIONS}=require('../src/services/grokExplanation/constants');
    const {mapGroqOutput,validateExplanation,groqOutputSchema}=require('../src/services/grokExplanation/explanationValidator');
    const {createContextStore}=require('../src/services/grokExplanation/explanationContext');
    const store=createContextStore(),context=store.verifyContext(owner,store.mintContext(owner,ml));
    const wire={};outputFor(context).explanations.forEach(({major_id,rank,...text},i)=>{wire['rank'+(i+1)]=text;});
    assert.equal(Object.hasOwn(groqOutputSchema().properties,'limitations'),false);
    assert.equal(validateExplanation(mapGroqOutput(wire,context),context).limitations,RESEARCH_LIMITATIONS);
    assert.match(RESEARCH_LIMITATIONS,/nghiên cứu/iu);assert.match(RESEARCH_LIMITATIONS,/chưa (?:được )?kiểm chứng/iu);
    assert.throws(()=>mapGroqOutput({...wire,limitations:'VALIDATED'},context),ExplanationError);
    assert.throws(()=>mapGroqOutput(wire,{...context,research_status:'VALIDATED'}),ExplanationError);
    const s=createExplanationService({config,fetchImpl:fakeProvider()});
    const result=await s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true});
    assert.equal(result.research_status,RESEARCH_STATUS);assert.equal(result.limitations,RESEARCH_LIMITATIONS);
    for(const claim of ['Mô hình đã được xác thực trên học sinh Việt Nam.','Kết quả đã được kiểm chứng.','The model is scientifically validated.','Guaranteed career success.']){
        const bad=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].reason=claim;return out;})});
        await assert.rejects(bad.explain(owner,{context_token:bad.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE');
    }
    store.clear();
});

test('Groq prompt matches provider-owned text schema and preserves locked runtime limits',()=>{
 const {buildGroqRequest}=require('../src/services/grokExplanation/explanationPrompt');
 const request=buildGroqRequest({majors:ml.top3},'openai/gpt-oss-20b');
 const text=request.messages[0].content;
 assert.ok(!text.includes('Giữ nguyên major_id và rank'));
 assert.ok(text.includes('Không sinh lại các trường này'));
 assert.ok(text.includes('reason từ 8 đến 450 ký tự'));
 assert.ok(text.includes('explore từ 8 đến 350 ký tự'));
 assert.ok(text.includes('Không sinh trường limitations'));
 assert.deepEqual(request.response_format.json_schema.schema.required,['rank1','rank2','rank3']);
 assert.equal(request.max_completion_tokens,1500);assert.equal(request.reasoning_effort,'low');
 assert.equal(Object.hasOwn(request,'reasoning_format'),false);
});

test('Groq network boundary: multiple actual synthetic profiles retain strict wire contract and backend facts',async()=>{
    const second=(await mlService.evaluateProfile([1,2,5,2,3,4,5,5,1,5,5,3,2,5,2,1,2,4,3,3,5,2,2,3,3,2,3])).ml_ranking;
    assert.equal(second.status,'SUCCESS');
    assert.notDeepEqual(second.top3.map(m=>m.major_id),ml.top3.map(m=>m.major_id));
    let sharedSchema,sharedSystem;
    for(const profile of [ml,second]){
        const before=JSON.stringify(profile),calls=[];
        const s=createExplanationService({config,fetchImpl:fakeProvider(calls)});
        // responseFor intentionally validates identity against the fixture being exercised.
        const originalMl=ml;ml=profile;
        try{
            const token=s.mintContext(owner,profile),body={context_token:token,consent:true};
            const result=await s.explain(owner,body);await s.explain(owner,body);
            assert.equal(calls.length,1);
            const {url,options,body:wire,context}=calls[0];
            assert.equal(url,'https://api.groq.com/openai/v1/chat/completions');
            assert.equal(options.method,'POST');assert.equal(options.redirect,'error');assert.ok(options.signal instanceof AbortSignal);
            assert.equal(wire.response_format.type,'json_schema');assert.equal(wire.response_format.json_schema.strict,true);
            if(sharedSchema===undefined){sharedSchema=JSON.stringify(wire.response_format);sharedSystem=wire.messages[0].content;}
            else{assert.equal(JSON.stringify(wire.response_format),sharedSchema);assert.equal(wire.messages[0].content,sharedSystem);}
            assert.deepEqual(wire.response_format.json_schema.schema.required,['rank1','rank2','rank3']);
            assert.equal(wire.max_completion_tokens,1500);assert.equal(Object.hasOwn(wire,'store'),false);
            assert.equal(wire.reasoning_effort,'low');
            assert.deepEqual(context.majors.map(m=>m.major_id),profile.top3.map(m=>m.major_id));
            for(const k of ['answers','userId','sessionId','cookie','email'])assert.equal(Object.hasOwn(context,k),false);
            for(const [i,e]of result.explanations.entries()){
                assert.equal(e.major_id,profile.top3[i].major_id);assert.equal(e.rank,profile.top3[i].rank);
                assert.ok(e.reason.includes(profile.top3[i].soc_code));assert.ok(e.reason.includes(profile.top3[i].pearson_r.toFixed(2)));
            }
            assert.equal(JSON.stringify(profile),before);
        }finally{ml=originalMl;}
    }
});

test('Groq runtime: A/B payloads already contain low without a transport injecting it',async()=>{
    const second=(await mlService.evaluateProfile([1,2,5,2,3,4,5,5,1,5,5,3,2,5,2,1,2,4,3,3,5,2,2,3,3,2,3])).ml_ranking;
    for(const profile of [ml,second]){
        const originalMl=ml;ml=profile;
        try{
            let runtimeWire;const received=[],provider=fakeProvider(received);
            // Observe the runtime payload; pass the same options through unchanged.
            const transport=(url,options)=>{
                runtimeWire=JSON.parse(options.body);
                assert.equal(runtimeWire.reasoning_effort,'low');
                return provider(url,options);
            };
            const s=createExplanationService({config:()=>({...config(),model:'openai/gpt-oss-20b'}),fetchImpl:transport});
            const body={context_token:s.mintContext(owner,profile),consent:true};
            const result=await s.explain(owner,body);await s.explain(owner,body);
            assert.equal(received.length,1);
            const observed=structuredClone(received[0].body);
            assert.equal(observed.reasoning_effort,'low');
            assert.deepEqual(observed,runtimeWire);
            assert.equal(observed.max_completion_tokens,1500);
            assert.equal(observed.response_format.json_schema.strict,true);
            assert.equal(result.status,'SUCCESS');
            assert.deepEqual(result.explanations.map(e=>[e.major_id,e.rank]),profile.top3.map(m=>[m.major_id,m.rank]));
            const bad=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].reason='Pearson r = 0.99 is guaranteed';return out;})});
            await assert.rejects(bad.explain(owner,{context_token:bad.mintContext(owner,profile),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE');
        }finally{ml=originalMl;}
    }
});

test('Groq diagnostics: usage and reasoning counters are observable without content or secret leakage',async t=>{
    const logs=t.mock.method(console,'info',()=>{});
    const {createGroqClient}=require('../src/services/grokExplanation/groqClient');
    const data={object:'chat.completion',x_groq:{id:'req_0123456789abcdef'},usage:{completion_tokens:1500,completion_tokens_details:{reasoning_tokens:1200}},choices:[{index:0,finish_reason:'length',message:{role:'assistant',reasoning:'PRIVATE_REASONING',content:'PRIVATE_CONTENT'}}]};
    let calls=0;const client=createGroqClient({fetchImpl:async()=>{calls++;return new Response(JSON.stringify(data));}});
    await assert.rejects(client.request({majors:ml.top3},config()),e=>e.code==='PROVIDER_INCOMPLETE_RESPONSE');
    assert.equal(calls,1);assert.equal(logs.mock.callCount(),1);
    assert.deepEqual(logs.mock.calls[0].arguments[1],{httpStatus:200,requestId:'req_0123456789abcdef',finishReason:'length',completionTokens:1500,reasoningTokens:1200,reasoningPresent:true});
    assert.ok(!JSON.stringify(logs.mock.calls).includes('PRIVATE_'));
    assert.ok(!JSON.stringify(logs.mock.calls).includes(config().apiKey));
});

test('Groq content cannot supply numeric Pearson, O*NET or major codes in prose',async()=>{
    for(const text of ['Pearson r = 0.999 proves this result.','O*NET-SOC: 11-1011.00 is the predicted occupation.','Mã ngành 9999999 là kết quả của bạn.']){
        const s=createExplanationService({config,fetchImpl:fakeProvider([],out=>{out.explanations[0].reason=text;return out;})});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code==='PROVIDER_UNSAFE_RESPONSE');
    }
});

test('Groq HTTP 400 diagnostics: allowlist error classifications without leaking provider text',async t=>{
    const warnings=t.mock.method(console,'warn',()=>{});
    const {createGroqClient}=require('../src/services/grokExplanation/groqClient');
    let calls=0;
    const client=createGroqClient({fetchImpl:async()=>{calls++;return new Response(JSON.stringify({error:{type:'invalid_request_error',code:'json_validate_failed',param:'PRIVATE_PARAM',message:'PRIVATE_RESPONSE',failed_generation:'PRIVATE_GENERATION'}}),{status:400});}});
    await assert.rejects(client.request({majors:ml.top3},config()),e=>e.code==='PROVIDER_MODEL_OR_REQUEST_INVALID');
    assert.equal(calls,1);
    assert.deepEqual(warnings.mock.calls[0].arguments[1],{httpStatus:400,requestId:'UNAVAILABLE',type:'invalid_request_error',code:'json_validate_failed',param:'OTHER_OR_MISSING',finishReason:'OTHER_OR_MISSING',completionTokens:null,reasoningTokens:null,reasoningPresent:false});
    assert.ok(!JSON.stringify(warnings.mock.calls).includes('PRIVATE_'));
});
test('explanation: rate limit enforced before provider request',async()=>{
    const calls=[],s=createExplanationService({config,maxCallsPerMinute:1,fetchImpl:fakeProvider(calls)}),body={context_token:s.mintContext(owner,ml),consent:true};
    await s.explain(owner,body);
    await assert.rejects(s.explain(owner,{...body,context_token:s.mintContext(owner,ml)}),e=>e.status===429);assert.equal(calls.length,1);
});

test('explanation: context is bound to both the account and session and binding never leaves the server',async()=>{
    const calls=[],s=createExplanationService({config,fetchImpl:fakeProvider(calls)}),token=s.mintContext(owner,ml);
    for(const other of [{...owner,userId:'synthetic-B'},{...owner,sessionId:'different-session'}])
        await assert.rejects(s.explain(other,{context_token:token,consent:true}),e=>e.code==='INVALID_CONTEXT');
    await assert.rejects(s.explain(null,{context_token:token,consent:true}),e=>e.code==='EXPLANATION_AUTH_REQUIRED');
    assert.equal(calls.length,0);
    await s.explain(owner,{context_token:token,consent:true});
    for(const value of Object.values(owner))assert.ok(!JSON.stringify(calls[0].body).includes(value));
});

test('explanation: successful duplicate calls reuse RAM result without another provider charge or mutation',async()=>{
    const calls=[],s=createExplanationService({config,fetchImpl:fakeProvider(calls)}),body={context_token:s.mintContext(owner,ml),consent:true};
    const first=await s.explain(owner,body);first.explanations[0].rank=999;
    const next=await s.explain(owner,body);assert.equal(calls.length,1);assert.equal(next.explanations[0].rank,ml.top3[0].rank);
});

test('explanation: at most three failed attempts per context and no automatic retries',async()=>{
    let calls=0;const s=createExplanationService({config,fetchImpl:async()=>{calls++;return new Response('',{status:500});}}),body={context_token:s.mintContext(owner,ml),consent:true};
    for(let i=0;i<3;i++)await assert.rejects(s.explain(owner,body),e=>e.code==='PROVIDER_UNAVAILABLE');
    await assert.rejects(s.explain(owner,body),e=>e.code==='CONTEXT_CALL_LIMIT');assert.equal(calls,3);
});
test('explanation: concurrent provider requests are bounded',async()=>{
    let release,entered;
    const ready=new Promise(resolve=>{entered=resolve;});
    const s=createExplanationService({config,fetchImpl:async(url,options)=>{const context=JSON.parse(JSON.parse(options.body).messages[1].content);entered();return new Promise(resolve=>{release=()=>resolve(responseFor(outputFor(context)));});}});
    const body={context_token:s.mintContext(owner,ml),consent:true},first=s.explain(owner,body);
    await ready;
    try { await assert.rejects(s.explain(owner,body),e=>e.code==='EXPLANATION_RATE_LIMIT'); }
    finally { release(); }
    assert.equal((await first).status,'SUCCESS');
});
test('explanation: incomplete, oversized and invalid provider payloads rejected',async()=>{
    for(const response of [()=>new Response(JSON.stringify({status:'incomplete',output:[]})),()=>new Response('x'.repeat(33000)),()=>new Response('{broken}')]){
        const s=createExplanationService({config,fetchImpl:async()=>response()});
        await assert.rejects(s.explain(owner,{context_token:s.mintContext(owner,ml),consent:true}),e=>e.code.startsWith('PROVIDER_'));
    }
});

let server,origin;
before(async()=>{
    const express=require('express'),session=require('express-session'),app=express();
    const controller=require('../src/controllers/riasec27Controller');
    const gate=require('../src/middleware/riasec27PreviewGate').riasec27PreviewGate;
    app.use(express.json({limit:'10kb'}));
    app.use(session({secret:'synthetic-groq-session-test-secret',resave:false,saveUninitialized:false}));
    app.get('/test/login',(req,res)=>{req.session.user={id:'synthetic-A'};owner={userId:req.session.user.id,sessionId:req.sessionID};res.json({ok:true});});
    app.post('/api/riasec27/evaluate',gate,controller.evaluateAnswers);
    app.post('/api/riasec27/explain',gate,controller.explainResult);
    app.use((error,req,res,next)=>res.status(error.type==='entity.too.large'?413:400).json({error:'INVALID_INPUT'}));
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});origin=`http://127.0.0.1:${server.address().port}`;
    const response=await fetch(origin+'/test/login');sessionCookie=response.headers.get('set-cookie').split(';')[0];
});
after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
test('explanation HTTP: same preview gate blocks disabled/production/foreign Host without provider calls',async()=>{
    const old={env:process.env.NODE_ENV,flag:process.env.LABANAI_RIASEC27_PREVIEW};
    try{
        for(const [env,flag] of [['production','true'],['development','false']]){
            process.env.NODE_ENV=env;process.env.LABANAI_RIASEC27_PREVIEW=flag;
            const r=await fetch(origin+'/api/riasec27/explain',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(r.status,404);
        }
        process.env.NODE_ENV='development';process.env.LABANAI_RIASEC27_PREVIEW='true';
        const http=require('node:http');
        const status=await new Promise((resolve,reject)=>{const request=http.request(origin+'/api/riasec27/explain',{method:'POST',headers:{Host:'attacker.invalid','Content-Type':'application/json'}},response=>{response.resume();resolve(response.statusCode);});request.on('error',reject);request.end('{}');});
        assert.equal(status,403);
    }finally{if(old.env===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old.env;if(old.flag===undefined)delete process.env.LABANAI_RIASEC27_PREVIEW;else process.env.LABANAI_RIASEC27_PREVIEW=old.flag;}
});
test('explanation HTTP: binds a real P2 result, requires consent, preserves Top-3 on provider failure',async t=>{
    process.env.NODE_ENV='development';process.env.LABANAI_RIASEC27_PREVIEW='true';
    const calls=[],s=createExplanationService({config,fetchImpl:fakeProvider(calls)});
    t.mock.method(service,'mintContext',s.mintContext);t.mock.method(service,'explain',s.explain);
    const spy=t.mock.method(mlService,'evaluateProfile',mlService.evaluateProfile);
    const post=(route,body)=>fetch(origin+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const evaluated=await(await post('/api/riasec27/evaluate',{answers,history:{requestId:require('node:crypto').randomUUID(),includeAnswers:false}})).json();
    assert.equal(evaluated.ml_ranking.status,'SUCCESS');assert.equal(typeof evaluated.explanation_context_token,'string');
    const before=JSON.stringify(evaluated.ml_ranking.top3);
    assert.equal((await post('/api/riasec27/explain',{context_token:evaluated.explanation_context_token,consent:false})).status,400);
    const response=await post('/api/riasec27/explain',{context_token:evaluated.explanation_context_token,consent:true});assert.equal(response.status,200);
    const data=await response.json();assert.deepEqual(data.explanations.map(m=>m.major_id),evaluated.ml_ranking.top3.map(m=>m.major_id));
    assert.equal(spy.mock.callCount(),1);assert.equal(calls.length,1);assert.equal(JSON.stringify(evaluated.ml_ranking.top3),before);
    t.mock.method(service,'explain',async()=>{throw new ExplanationError('PROVIDER_UNAVAILABLE');});
    const failed=await post('/api/riasec27/explain',{context_token:evaluated.explanation_context_token,consent:true});assert.equal(failed.status,503);
    assert.equal((await failed.json()).message,'Chưa thể tạo lời giải thích bằng AI lúc này');
    assert.equal(spy.mock.callCount(),1);assert.equal(JSON.stringify(evaluated.ml_ranking.top3),before);
});
test('explanation HTTP: oversized requests fail before provider processing',async()=>{
    process.env.NODE_ENV='development';process.env.LABANAI_RIASEC27_PREVIEW='true';
    for(const [size,status] of [[8500,400],[11000,413]]){
        const response=await fetch(origin+'/api/riasec27/explain',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({context_token:'x'.repeat(size),consent:true})});
        assert.equal(response.status,status);
        const result=await response.json();assert.ok(!JSON.stringify(result).includes('x'.repeat(20)));
    }
});
test('Groq HTTP: quota yields safe 429 and Retry-After cooldown prevents another provider call',async t=>{
    let calls=0;
    const s=createExplanationService({config,fetchImpl:async()=>{calls++;return new Response('PRIVATE_QUOTA_DETAIL',{status:429,headers:{'Retry-After':'5'}});}});
    t.mock.method(service,'explain',s.explain);
    const body={context_token:s.mintContext(owner,ml),consent:true};
    for(let i=0;i<2;i++){
        const response=await fetch(origin+'/api/riasec27/explain',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        assert.equal(response.status,429);
        assert.equal(response.headers.get('retry-after'),'5');
        const data=await response.json();assert.equal(data.error,'PROVIDER_QUOTA_OR_RATE_LIMIT');
        assert.ok(!JSON.stringify(data).includes('PRIVATE_QUOTA_DETAIL'));
    }
    assert.equal(calls,1);
});
