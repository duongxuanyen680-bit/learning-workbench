#!/usr/bin/env python3
"""停机分类器 v2（按 Muse 补丁 1793277681.440419 + 我方回复 1793277732.334029）。
usage: classify-2v2.py TESTLOG CLOCKLOG [--events DIR] [--worker-dir DIR] [--vmfork LOG] [--reruns JSON]
判定（fail-closed）：
  受害 = 超时类失败 且 判超时时刻(单调,测得) 落在某个单调缺口内或缺口结束后 2 秒内
         且 该缺口单调跳变量 ≥ 该等待自己的超时值（保守充分条件，替代"剩余时间"）
  缺口 = 时钟日志相邻两点单调时间差 ≥10 秒（墙上跳变不算）；跳变量 = 单调差 - 1 秒采样间隔
  断言类失败 / 不在缺口附近（含恢复后很久才超时）/ 跳变不足 → 真失败
  判超时时刻、超时值、时钟覆盖 任一缺失 → 待查（不作废）；离线估算只作参考，不据此作废
"""
import sys,re,os,json,argparse,datetime as D
NEAR=2.0; MINGAP=10.0; SAMPLE=1.0
ap=argparse.ArgumentParser(); ap.add_argument('log'); ap.add_argument('clock')
ap.add_argument('--events'); ap.add_argument('--worker-dir'); ap.add_argument('--vmfork'); ap.add_argument('--reruns')
ap.add_argument('--repo',default='/workspace/workbench-wt/step10-2c-2')
A=ap.parse_args()
fmt=lambda w:D.datetime.fromtimestamp(w).strftime('%H:%M:%S.%f')[:-3] if w is not None else None
# ---- clock: (wall, mono) samples
S=[]
for l in open(A.clock):
    m=re.search(r'wall=([\d.]+) mono=([\d.]+)',l)
    if m: S.append((float(m.group(1)),float(m.group(2))))
gaps=[]
for (w0,m0),(w1,m1) in zip(S,S[1:]):
    if m1-m0>=MINGAP: gaps.append(dict(m0=m0,m1=m1,w0=w0,w1=w1,jump=round(m1-m0-SAMPLE,1),wall_jump=round(w1-w0-SAMPLE,1)))
wall_only=[dict(w0=w0,w1=w1,wall_jump=round(w1-w0-SAMPLE,1),mono_jump=round(m1-m0-SAMPLE,1)) for (w0,m0),(w1,m1) in zip(S,S[1:]) if w1-w0>=MINGAP and m1-m0<MINGAP]
def w2m(w):
    if not S or w<S[0][0] or w>S[-1][0]+SAMPLE*2: return None
    best=min(S,key=lambda s:abs(s[0]-w)); return best[1]+(w-best[0])
def m2w(m):
    best=min(S,key=lambda s:abs(s[1]-m)); return best[0]+(m-best[1])
# ---- events (v2 runs)
EV={}
if A.events and os.path.isdir(A.events):
    for fn in os.listdir(A.events):
        for l in open(os.path.join(A.events,fn)):
            try: e=json.loads(l)
            except: continue
            EV.setdefault((e['file'],e['name']),[]).append(e)
RR=json.load(open(A.reruns)) if A.reruns and os.path.exists(A.reruns) else {}
# ---- TAP leaf failures
raw=open(A.log,encoding='utf-8',errors='replace').read().split('\n')
strip=lambda l:re.sub(r'^[\d.]+\t(?:mono=[\d.]+\t)?','',l)
lines=[strip(l) for l in raw]
def blocks():
    for i,l in enumerate(lines):
        m=re.match(r'^(\s*)(not )?ok (\d+) - (.*)',l)
        if not m: continue
        ind,neg,num,name=m.groups(); blk=[]; j=i+1
        while j<len(lines) and not re.match('^'+ind+r'  \.\.\.$',lines[j]): blk.append(lines[j]); j+=1
        yield i,ind,bool(neg),name,'\n'.join(blk)
ALLB=list(blocks())
def until_timeout(stack):
    """超时值从源码读：until(check,msg,ms=N) 的调用点第三参数为数字字面量，或省略取默认值；其他一律 None"""
    fr=re.findall(r'^\s*(?:async )?(\S+) \((?:file://)?(/[^:]+):(\d+):(\d+)\)',stack,re.M)
    if not fr or fr[0][0]!='until': return None,None
    src=fr[0][1]; caller=next((f for f in fr[1:] if f[1]==src),None)
    if not caller: return None,None
    try: code=open(src,encoding='utf-8').read().split('\n')
    except: return None,None
    dm=re.search(r'function until\(\s*\w+\s*,\s*\w+\s*,\s*\w+\s*=\s*(\d+)\s*\)','\n'.join(code))
    text='\n'.join(code[int(caller[2])-1:])[int(caller[3])-1:]
    k=text.find('until(');
    if k<0 or not dm: return None,None
    depth=0;args=[];cur='';q=None;i=k+5
    while i<len(text):
        c=text[i]
        if q:
            cur+=c
            if c=='\\': cur+=text[i+1]; i+=2; continue
            if c==q: q=None
        elif c in '"\'`': q=c; cur+=c
        elif c in '([{': depth+=1; (cur:=cur+c) if depth>1 else None
        elif c in ')]}':
            depth-=1
            if depth==0: args.append(cur.strip()); break
            cur+=c
        elif c==',' and depth==1: args.append(cur.strip()); cur=''
        else: cur+=c
        i+=1
    args=[a for a in args if a]
    if len(args)<=2: return int(dm.group(1))/1000,'until 默认 %sms (%s:%s)'%(dm.group(1),os.path.basename(src),caller[2])
    if re.fullmatch(r'\d+',args[2]): return int(args[2])/1000,'until 第三参数 %sms'%args[2]
    return None,None
res=[]
for i,ind,neg,name,b in ALLB:
    if not neg or "failureType: 'subtestsFailed'" in b: continue
    dur=float((re.search(r'duration_ms: ([\d.]+)',b) or [0,0])[1])/1000
    # location 指向 test/ 下才用；被包装器（test-mono-2v.cjs）改写时，取栈里第一帧仓库 test/ 下的位置；都没有仍记 "?"（对不上事件 → 待查）
    lm=re.search(r"location: '(?:[^']*/)?(test/[^'/]+\.test\.mjs:\d+:\d+)'",b)
    sm=re.search(r"\((?:file://)?"+re.escape(A.repo.rstrip('/'))+r"/(test/[^():]+\.test\.mjs:\d+:\d+)\)",b)
    loc=lm.group(1) if lm else (sm.group(1) if sm else '?'); f=loc.split(':')[0]
    err=(re.search(r"error: (?:\|-\n\s*)?'?([^\n']*)",b) or [0,''])[1]
    stack=b.split('stack: |-')[-1] if 'stack: |-' in b else ''
    r=dict(name=name,loc=loc,file=f,duration_s=round(dur,1),err=err[:160])
    tm=re.search(r'[Tt]imeout (?:of )?(\d+)\s?ms|timed out after (\d+)\s?ms',b)
    u_to,u_src=until_timeout(stack)
    if tm:
        to=int(next(g for g in tm.groups() if g))/1000; tosrc='报错 %dms'%(to*1000)
        if u_to is not None and abs(u_to-to)>1e-9: to=None; tosrc='多层超时（报错 %s / until %s），不唯一'%(tm.group(0),u_src)
    else: to,tosrc=u_to,u_src
    r.update(timeout_s=to,timeout_src=tosrc)
    is_to=bool(tm) or tosrc is not None or re.search(r'TimeoutError|^\s*(?:async )?until \(',b,re.M)
    if not is_to: r.update(verdict='真失败',why='非超时类失败（断言/其他）'); res.append(r); continue
    if to is None: r.update(verdict='待查',why=('超时类但' + (tosrc or '读不到该等待的超时值'))); res.append(r); continue
    # 判超时时刻：只认 v2 事件里测得的 FAIL 单调时间
    evs=EV.get((f,name),[]); fm=next((e for e in evs if e['ev']=='FAIL'),None)
    st=next((e for e in evs if e['ev']=='START'),None); en=next((e for e in evs if e['ev']=='END'),None)
    if st: r['test_start']=fmt(st['wall'])+' mono=%.3f'%st['mono']
    if en: r['test_end']=fmt(en['wall'])+' mono=%.3f'%en['mono']
    if not fm:
        r.update(verdict='待查',why='缺判超时时刻（无 v2 事件，旧日志只有总耗时）')
        # 离线估算（仅参考）：worker stop − 本文件后续测试耗时
        wd=A.worker_dir
        wl=os.path.join(wd,os.path.basename(f)+'.log') if wd else None
        if wl and os.path.exists(wl):
            stop=None
            for x in open(wl):
                if 'worker stop' in x: stop=D.datetime.fromisoformat(x.split()[0].replace('Z','+00:00')).timestamp()
            idx=[k for k,bb in enumerate(ALLB) if bb[3]==name and bb[2]][0]; after=0.0
            for bb in ALLB[idx+1:]:
                if bb[1]!=ind: break
                after+=float((re.search(r'duration_ms: ([\d.]+)',bb[4]) or [0,0])[1])/1000
            if stop:
                e=stop-after; em=w2m(e)
                r['offline_estimate']=dict(test_end_est=fmt(e),test_start_est=fmt(e-dur),note='worker stop %s − 后续同文件测试 %.1fs；含收尾误差，未测得判超时时刻'%(fmt(stop),after))
                if em is not None:
                    g=[x for x in gaps if x['m0']<=em<=x['m1']+NEAR+1]
                    r['offline_estimate']['would_be']=('估算判超时落在缺口 %s–%s 后 %.1fs，跳变 %.1fs %s 超时 %.0fs'%(fmt(g[0]['w0']),fmt(g[0]['w1']),em-g[0]['m1'],g[0]['jump'],'≥' if g[0]['jump']>=to else '<',to)) if g else '估算判超时不在任何单调缺口附近'
        res.append(r); continue
    fmono=fm['mono']; r['timeout_at']=fmt(fm['wall'])+' mono=%.3f'%fmono
    if fmono<S[0][1] or fmono>S[-1][1]+SAMPLE*2: r.update(verdict='待查',why='判超时时刻不在时钟日志覆盖范围'); res.append(r); continue
    r['wait_interval']='[≥%s 起, %s 判超时]'%(fmt(m2w(fmono-to)),fmt(fm['wall']))+'（起点未测，按超时值反推下界）'
    near=[g for g in gaps if g['m1']<fmono<=g['m1']+min(NEAR,to)]
    if not near:
        prev=[g for g in gaps if g['m1']<fmono]
        r.update(verdict='真失败',why=('最近缺口结束于判超时前 %.1fs（>%.0fs，恢复后很久才超时）'%(fmono-prev[-1]['m1'],NEAR)) if prev else '判超时前无单调缺口')
        if prev: r['nearest_gap']='%s–%s mono+%.1fs'%(fmt(prev[-1]['w0']),fmt(prev[-1]['w1']),prev[-1]['jump'])
        res.append(r); continue
    g=near[-1]; r.update(gap='%s–%s'%(fmt(g['w0']),fmt(g['w1'])),mono_jump=g['jump'],wall_jump=g['wall_jump'],after_gap_end_s=round(fmono-g['m1'],2))
    if g['jump']>=to: r.update(verdict='停机受害',why='判超时在缺口结束后 %.2fs（≤min(%.0fs,超时)）且单调跳变 %.1fs ≥ 超时 %.0fs'%(fmono-g['m1'],NEAR,g['jump'],to))
    else: r.update(verdict='真失败',why='单调跳变 %.1fs < 超时 %.0fs，停机推不过线'%(g['jump'],to))
    res.append(r)
for r in res:
    if r['verdict']=='停机受害':
        rr=RR.get(r['file']); r['rerun']=rr if rr else '未单跑'
        if A.vmfork and os.path.exists(A.vmfork): r['vmfork_side']=[l.strip() for l in open(A.vmfork) if 'NEW' in l][-3:]
for r in res: print(json.dumps(r,ensure_ascii=False))
if os.environ.get('CLASSIFY_GAPS'):
    for g in gaps: print('#GAP %s–%s mono+%.1f wall+%.1f'%(fmt(g['w0']),fmt(g['w1']),g['jump'],g['wall_jump']),file=sys.stderr)
    for g in wall_only: print('#WALL-ONLY %s–%s wall+%.1f mono+%.1f（不算缺口）'%(fmt(g['w0']),fmt(g['w1']),g['wall_jump'],g['mono_jump']),file=sys.stderr)
