#!/usr/bin/env python3
# usage: classify-2g.py TESTLOG CLOCKLOG [--worker-dir DIR]  (offline mode: no ts prefix, end≈worker stop)
import sys,re,datetime as D,os,json
log,clk=sys.argv[1],sys.argv[2]; wdir=sys.argv[4] if len(sys.argv)>4 else None
gaps=[];p=None
for l in open(clk):
    m=re.search(r'wall=([\d.]+)',l)
    if not m: continue
    w=float(m.group(1))
    if p is not None and w-p>=10: gaps.append((p,w))
    p=w
lines=open(log,encoding='utf-8',errors='replace').read().split('\n')
fmt=lambda t:D.datetime.fromtimestamp(t).strftime('%H:%M:%S')
res=[]
for i,l in enumerate(lines):
    m=re.match(r'^(?:([\d.]+)\t)?(\s*)not ok \d+ - (.*)',l)
    if not m: continue
    ts,ind,name=m.groups()
    blk=[];j=i+1
    while j<len(lines) and not re.match(r'^(?:[\d.]+\t)?'+ind+r'\.\.\.$',lines[j]): blk.append(re.sub(r'^[\d.]+\t','',lines[j]));j+=1
    b='\n'.join(blk)
    if "failureType: 'subtestsFailed'" in b: continue
    dur=float((re.search(r'duration_ms: ([\d.]+)',b) or [0,0])[1])/1000
    loc=(re.search(r"location: '.*/(test/[^']+)'",b) or [0,'?'])[1]
    f=loc.split(':')[0]
    tm=re.search(r'[Tt]imeout (?:of )?(\d+)\s?ms|timed out after (\d+)ms',b)
    to=int(next(g for g in tm.groups() if g))/1000 if tm else 30.0
    tosrc='报错' if tm else '未写明,按30s'
    if ts: end=float(ts); mode='ts'
    else:
        mode='offline'; end=None
        wl=os.path.join(wdir or '',os.path.basename(f)+'.log')
        if wdir and os.path.exists(wl):
            for x in open(wl):
                if 'worker stop' in x: end=D.datetime.fromisoformat(x.split()[0].replace('Z','+00:00')).timestamp()
    if end is None: res.append(dict(name=name,loc=loc,verdict='真失败(无时间)'));continue
    st=end-dur
    ov=[(a,b2) for a,b2 in gaps if a<end and b2>st]
    ok=[g for g in ov if g[1]-g[0]>=to]
    v='停机受害' if ok else '真失败'
    res.append(dict(name=name,loc=loc,file=f,start=fmt(st),end=fmt(end),mode=mode,timeout=to,tosrc=tosrc,
      gaps=['%s-%s(%ds)'%(fmt(a),fmt(b2),b2-a) for a,b2 in ov],verdict=v))
for r in res: print(json.dumps(r,ensure_ascii=False))
