import glob,json as J,math as m,os
from statistics import median as M
L=m.log;E=.14
I,N,S,P,K='insufficient_data','no_change','sustained_rise','step_stable','spike_recovery'
def O(s):
 s=sorted(s);g,k=max((s[i]-s[i-1],i)for i in range(1,len(s)))
 return M(s[k:])if g>=L(2)else M(s)
def A(t,v):
 l=sorted(map(L,v));f=0
 if len(l)>7:
  g,k=max((l[i]-l[i-1],i)for i in range(4,len(l)-3))
  if g>=L(4)and l[k-1]<=L(.35)+M(l[k:]):f=m.exp((l[k-1]+l[k])/2)
 a=[(x,L(z))for x,z in zip(t,v)if z>f]
 if len(a)<15 or a[-1][0]-a[0][0]<14:return I,None
 t=[x for x,_ in a];y=[z for _,z in a];n=len(y)
 if n>600:d=n//600;t=t[::d];y=y[::d];n=len(y)
 u=[O(y[max(0,i-10):i+11])for i in range(n)]
 g=M([abs(p-q)for p,q in zip(y,u)])
 op=M(u[:max(3,n//4)]);tl=M(u[-n//10:])
 pk,tr=max(u),min(u);mv,up,dn=tl-op,pk-op,op-tr;sc=max(abs(mv),up,dn)
 if sc<E:return N,None
 if up>=E and pk-tl>=.45*up:b=K
 elif mv>=E:b=S
 elif dn>=E:b=P
 else:return N,None
 tol=max(.08*sc,2*g);hi,lo=op+tol,op-tol
 if b==S and u[-1]-u[-n//4]<.08*max(mv,up):b=P
 if b==K:i=next((j for j in range(n)if u[j]>hi),n)
 else:i=max([j for j in range(n)if u[j]<=(hi if mv>=0 else lo)],default=-1)+1
 if i>=n:return N,None
 return b,t[i]
def main():
 s=os.getenv('MAKEFUN_INPUT_DIR','/input');d=os.getenv('MAKEFUN_OUTPUT_DIR','/output')
 os.makedirs(d,exist_ok=True)
 for f in glob.glob(s+'/*.in'):
   x=J.load(open(f));b,o=A(x['timestamps'],x['values'])
   J.dump({'label':b,'onset_time':o},open(f'{d}/{f.split("/")[-1][:-3]}.out','w'))
main()
