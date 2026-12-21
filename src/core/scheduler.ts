// A permit spans one request, never a complete agent turn or a tool wait.
export class RequestPool {
  private active = 0;
  private used = 0;
  private waiting: Array<{cost:number; start:()=>void}> = [];

  constructor(private capacity:()=>number = ()=>1, private budget:()=>number = ()=>Infinity) {}

  async run<T>(cost:number, signal:AbortSignal|undefined, work:()=>Promise<T>):Promise<T> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve,reject)=>{
      const entry = {cost, start:()=>{
        signal?.removeEventListener("abort",cancel);
        resolve();
      }};
      const cancel = () => {
        const index=this.waiting.indexOf(entry);
        if(index>=0) this.waiting.splice(index,1);
        reject(signal?.reason ?? new Error("Cancelled"));
        this.pump();
      };
      signal?.addEventListener("abort",cancel,{once:true});
      this.waiting.push(entry);
      this.pump();
    });
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      this.active--;
      this.used-=cost;
      this.pump();
    }
  }
  pump(){
    while(this.waiting.length && this.active < this.capacity()){
      const next=this.waiting[0];
      if(this.active && this.used+next.cost > this.budget()) break;
      this.waiting.shift();
      this.active++;
      this.used+=next.cost;
      next.start();
    }
  }
}
