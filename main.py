# SPDX-License-Identifier: MIT
import json as J,math as m,os
from statistics import median as M
L=m.log;E=.14
I,N,S,P,K='insufficient_data','no_change','sustained_rise','step_stable','spike_recovery'
def O(s):
 s=sorted(s);n=len(s)
 if n<4:return s[n//2]
 a=max(1,int(.15*n));b=min(n-2,int(.85*n))
 g,k=max((s[i]-s[i-1],i)for i in range(a,b+1))
 return M(s[k:])if g>=L(2)else s[n//2]
def C(y,k):
 h=k//2;n=len(y);o=[O(y[max(0,i-h):i+h+1])for i in range(n)]
 return[o[0]]+[M(o[i-1:i+2])for i in range(1,n-1)]+[o[-1]]
def F(v):
 n=len(v)
 if n<12:return 0
 l=sorted(map(L,v));g,k=max((l[i]-l[i-1],i)for i in range(4,n-3))
 return m.exp((l[k-1]+l[k])/2)if g>=L(4)and k<=.6*n and l[k-1]<=L(.35)+M(l[k:])and l[k-1]-l[0]<=L(60)else 0
def A(t,v):
 if len(t)<4:return I,None
 f=F(v);a=[(x,L(z))for x,z in zip(t,v)if z>f]
 if len(a)<15:return I,None
 t,y=zip(*a)
 if t[-1]-t[0]<14:return I,None
 n=len(y)
 if n>600:e=n//600;t,y,n=t[::e],y[::e],len(y[::e])
 u=C(y,max(9,min(41,n//6)));v5=C(y,5)
 r=[y[i]-u[i]for i in range(n)];g=1.4826*M([abs(x-M(r))for x in r])
 w=sorted(u[:max(3,n//4)]);k=int(.25*len(w));op=M(w[k:len(w)-k])
 tl=M(u[-max(3,n//10):]);pk,tr=max(u),min(u)
 mv,up,dn=tl-op,pk-op,op-tr;sc=max(abs(mv),up,dn)
 if sc<E:return N,None
 rc=(pk-tl)/up if up>0 else 0
 b=P if dn>=E and mv<=-.5*dn and dn>up else K if up>=E and rc>=.45 else S if mv>=E else P if dn>=E and tl<=op-.3*dn else 0
 if not b:return N,None
 tol=max(.08*sc,2*g,1e-3);hi,lo=op+tol,op-tol
 if b==S:
  q=max(4,n//4);x=t[-q:];z=u[-q:]
  mx=sum(x)/q;my=sum(z)/q;xx=sum((w2-mx)**2 for w2 in x)
  if xx and sum((w2-mx)*(w3-my)for w2,w3 in zip(x,z))*(t[-1]-t[-q])<.08*max(mv,up)*xx:b=P
 if b==K:i=next((j for j in range(n)if v5[j]>hi),None)
 else:
  sm=[0.]*n;sa=[0.]*n;sm[-1]=sa[-1]=v5[-1]
  for j in range(n-2,-1,-1):sm[j]=min(sm[j+1],v5[j]);sa[j]=max(sa[j+1],v5[j])
  if mv<0:
   i=next((j for j in range(n)if v5[j]<lo and sa[j]<hi),None)
   if i is None and b==P:i=next((j for j in range(n)if v5[j]<lo),None)
  else:
   i=next((j for j in range(n)if v5[j]>hi and sm[j]>lo),None)
   if i is not None and b==S:
    xs=t[i:];zs=u[i:];mx=sum(xs)/len(xs);mz=sum(zs)/len(zs);sxx=sum((x-mx)**2 for x in xs)
    b1=sum((x-mx)*(z-mz)for x,z in zip(xs,zs))/sxx if sxx else 0
    if 0<b1<.03:
     x0=mx+(op-mz)/b1;q=i
     while q>0 and u[q-1]>op:q-=1
     x0=max(x0,t[q])
     while i>0 and t[i-1]>x0:i-=1
 if i is None:return N,None
 if not(i>=6 and t[i-1]-t[0]>=10 and n-i>=7 and t[-1]-t[i]>=14):return I,None
 if b==K:
  s=u[i:];x=max(s);base=M(u[:max(3,i)])
  if x-base<E or x-M(s[-max(3,len(s)//4):])<.45*(x-base):return I,None
 return b,t[i]
s=os.getenv('MAKEFUN_INPUT_DIR','/input');d=os.getenv('MAKEFUN_OUTPUT_DIR','/output')
os.makedirs(d,exist_ok=True)
for f in os.listdir(s):
 if f.endswith('.in'):
  x=J.load(open(f'{s}/{f}'));b,o=A(x['timestamps'],x['values'])
  open(f'{d}/{f[:-3]}.out','w').write(J.dumps({'label':b,'onset_time':o}))
