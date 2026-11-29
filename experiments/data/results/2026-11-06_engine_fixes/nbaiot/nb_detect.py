"""N-BaIoT, Device world: first-flag latency per attack class and benign false alarms, continuous clock.
Flag = evidence.device < 0.25 (the trust engine's single-signal step-up line). Same rows as nbaiot_auc.py."""
import csv,sys,copy,json
sys.path.insert(0,sys.argv[1])
from cte.evidence.device import DeviceEvidence
from cte.event_tuple import UniversalEventTuple
from cte.contracts import TelemetryEvent
D=sys.argv[2]; CL=["gafgyt.combo","gafgyt.junk","gafgyt.scan","gafgyt.tcp","gafgyt.udp","mirai.ack","mirai.scan","mirai.syn","mirai.udp","mirai.udpplain"]
def rows(p,s,c):
    out=[]
    try:
        for i,r in enumerate(csv.DictReader(open(p))):
            if i<s: continue
            if i>=s+c: break
            out.append(max(0,int(float(r['MI_dir_L0.1_mean']))))
    except FileNotFoundError: pass
    return out
def tup(ts,n): return UniversalEventTuple.from_telemetry(TelemetryEvent(ts=ts,sender_device_id='d',user_id='u',resource_id='r',dst_ip='0.0.0.0',msg_type=1,payload_bytes=n,policy_status='ALLOW'))
out={}
for dev in range(1,10):
    b=rows(f'{D}/{dev}.benign.csv',200,12000)
    ev=DeviceEvidence(min_events=60); ts=1_700_000_000
    for n in b[:6000]: ev.process(tup(ts,n)); ts+=1
    fl=0; ep=0; last=False
    for n in b[6000:]:
        f=ev.process(tup(ts,n)).value<0.25; ts+=1; fl+=f; ep+= (f and not last); last=f
    trained=copy.deepcopy(ev); res={'benign_flag_share':round(fl/6000,4),'benign_alarm_episodes_per_h':round(ep/(6000/3600),2),'classes':{}}
    for c in CL:
        a=rows(f'{D}/{dev}.{c}.csv',0,3000)
        if not a: continue
        e=copy.deepcopy(trained); t=ts; first=None; flagged=0
        for i,n in enumerate(a):
            f=e.process(tup(t,n)).value<0.25; t+=1; flagged+=f
            if f and first is None: first=i
        res['classes'][c]={'first_flag_row':first,'flagged_share':round(flagged/len(a),3)}
    det=[v['first_flag_row'] for v in res['classes'].values()]
    res['detected']=f"{sum(x is not None for x in det)}/{len(det)}"; res['median_first_flag_row']=sorted(x for x in det if x is not None)[len([x for x in det if x is not None])//2] if any(x is not None for x in det) else None
    out[dev]=res
    print(dev,res['benign_flag_share'],res['benign_alarm_episodes_per_h'],res['detected'],res['median_first_flag_row'],flush=True)
json.dump(out,open(sys.argv[3],'w'),indent=1)
