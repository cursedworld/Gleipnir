import { describe, expect, it } from "vitest";
import { speedReport, type SpeedSample } from "../basaltSpeed";

const row = (decodeTps: number):SpeedSample => ({
  ttftMs:100,totalMs:2000,toolCallSource:"none",generated:110,engineSpeed:true,decodeTps,
});

describe("Basalt speed", () => {
  it("does not turn short calls or estimates into a slowdown", () => {
    const report=speedReport([{...row(12),interrupted:true},{...row(10),generated:10},
      {...row(15),engineSpeed:false},row(NaN),row(80)]);
    expect(report).toMatchObject({current:80,count:1,drop:0,hints:[]});
    expect(report.acceptance).toBeUndefined();
  });
  it("weighs draft counts, ignores a single outlier and compares to prior responses", () => {
    const report=speedReport([row(89),row(90),row(170),
      {...row(46),drafts:{accepted:1,offered:1},window:{tokens:10,count:2}},
      {...row(45),drafts:{accepted:19,offered:99},window:{tokens:30,count:18}},
      {...row(42),promptSize:51000}]);
    expect(report).toMatchObject({current:45,baseline:90,drop:50,width:2,acceptance:20,hints:["draft","context"]});
  });
  it("expires old results after twelve more requests", () => {
    expect(speedReport([row(80),...Array.from({length:12},()=>({...row(2),generated:1}))]).current).toBeUndefined();
  });
  it("only hints at sustained resource pressure", () => {
    const sample={...row(40),hardware:{vramFree:150,ramFree:1500,gpuUtil:40,cpuPct:90,diskReadMb:330}};
    expect(speedReport([sample,row(40)]).hints).toEqual([]);
    expect(speedReport([sample,row(40),sample]).hints).toEqual(["ram","vram","cpu","disk"]);
  });
});
