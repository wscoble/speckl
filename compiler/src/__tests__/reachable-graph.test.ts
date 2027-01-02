import { describe, expect, it } from 'vitest';
import { exportReachableGraph } from '../reachable-graph.js';
import { parseSpeckContent } from '../parser.js';
import { parseSpeckContent as parseWalker } from '../line-walker/parser.js';
const fixture=`speck Lamp {
 state { lit: Bool; count: Nat }
 init { lit := false; count := 0 }
 action On { require not lit
 lit := true
 count := 1
 emit Click { value: count }
 }
 action Off { require lit
 lit := false
 emit Click { value: count }
 }
}`;
describe('exportReachableGraph',()=>{
 it('enumerates reachable guarded edges and evaluates effects after ordered assignments',()=>{const g=exportReachableGraph(fixture);expect(g.handlers).toEqual(['On','Off']);expect(g.nodes).toEqual([{state:{lit:false,count:0},next:{On:{to:1,effects:[{kind:'Click',data:{value:1}}]}}},{state:{lit:true,count:1},next:{Off:{to:2,effects:[{kind:'Click',data:{value:1}}]}}},{state:{lit:false,count:1},next:{On:{to:1,effects:[{kind:'Click',data:{value:1}}]}}}]);expect(g.coverage).toEqual(['On','Off']);});
 it('fails closed when unsupported constructs or state limits are encountered',()=>{expect(()=>exportReachableGraph(fixture.replace('count := 1','if lit { count := 1 }'))).toThrow(/unsupported/);expect(()=>exportReachableGraph(fixture,undefined,{maxStates:1})).toThrow(/state bound exceeded/);});
 it('rejects Map state instead of claiming generated-runtime parity',()=>{const source=`speck MapState {\n state { table: Map<Int, Int> := emptyMap }\n init { }\n action Wait { require true }\n}`;expect(()=>exportReachableGraph(source,'MapState')).toThrow(/unsupported Map state table/);});
 it('names a missing init block',()=>{const source=`speck NoInit {\n state { n: Nat }\n action Wait { require true }\n}`;expect(()=>exportReachableGraph(source,'NoInit')).toThrow(/missing init block/);});
 it('names List and String state',()=>{
  expect(()=>exportReachableGraph(`speck Lists {\n state { xs: List(Nat) }\n init { xs := emptyList }\n action Wait { require true }\n}`,'Lists')).toThrow(/unsupported List state xs/);
  expect(()=>exportReachableGraph(`speck Names {\n state { label: String }\n init { label := "a" }\n action Wait { require true }\n}`,'Names')).toThrow(/unsupported String state label/);
 });
 it('names a return statement',()=>{const source=counter.replace('n := n + 1','n := n + 1\n    return n');expect(()=>exportReachableGraph(source)).toThrow(/return in action Step is unsupported/);});
 it('restricts edges to an explicit next relation and rejects unknown next actions',()=>{const limited=fixture.slice(0,-1)+' next: On\n}';expect(exportReachableGraph(limited).nodes.map(n=>Object.keys(n.next))).toEqual([['On'],[]]);expect(()=>exportReachableGraph(fixture.slice(0,-1)+' next: Missing\n}')).toThrow(/unknown action/);});
 it('matches a separate finite-state oracle over varied seeded guarded effects',()=>{
  let seed=0x73b19;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/0x1_0000_0000;};
  for(let round=0;round<32;round++){
   const init={x:random()<0.5,y:random()<0.5};
   type GeneratedAction={name:string;guardVar:'x'|'y';guardValue:boolean;target:'x'|'y';toggle:boolean};
   const actions=Array.from({length:1+Math.floor(random()*5)},(_,i):GeneratedAction=>({name:`A${i}`,guardVar:random()<0.5?'x':'y',guardValue:random()<0.5,target:random()<0.5?'x':'y',toggle:random()<0.5}));
   const source=`speck Generated {\n state {\n x: Bool\n y: Bool\n }\n init {\n x := ${init.x}\n y := ${init.y}\n }\n ${actions.map(a=>`action ${a.name} {\n require ${a.guardVar} == ${a.guardValue}\n ${a.target} := ${a.toggle?`not ${a.target}`:`${!a.guardValue}`}\n }`).join('\n ')}\n}`;
   const nodes:{state:{x:boolean;y:boolean};next:Record<string,{to:number,effects:never[]} >}[]=[];const seen=new Map<string,number>();const queue:{x:boolean;y:boolean}[]=[];
   const add=(state:{x:boolean;y:boolean})=>{const key=JSON.stringify(state);let id=seen.get(key);if(id===undefined){id=nodes.length;seen.set(key,id);nodes.push({state,next:{}});queue.push({...state});}return id;};add(init);
   for(let index=0;index<queue.length;index++)for(const a of actions){const prior=queue[index];if(prior[a.guardVar]!==a.guardValue)continue;const next={...prior,[a.target]:a.toggle?!prior[a.target]:!a.guardValue};nodes[index].next[a.name]={to:add(next),effects:[]};}
   const expectedCoverage=actions.filter(a=>nodes.some(n=>n.state[a.guardVar]===a.guardValue)).map(a=>a.name);
   const actual=exportReachableGraph(source);
   const rd=exportReachableGraph(parseSpeckContent(source));
   const walker=exportReachableGraph(parseWalker(source));
   expect(actual,`default frontend seed case ${round}`).toEqual(rd);
   expect(rd,`cross-frontend seed case ${round}`).toEqual(walker);
   expect(actual.nodes,`oracle seed case ${round}`).toEqual(nodes);expect(actual.coverage,`oracle seed case ${round}`).toEqual(expectedCoverage);
  }
 });
});

const counter = `speck Counter {
  state { n: Nat }
  init { n := 0 }
  action Step {
    require n < 2
    n := n + 1
  }
}`;

describe('bounded graph evaluation', () => {
  it('checks integer comparisons and records effects at the point of emission', () => {
    const source = counter.replace('n < 2', '(n >= 0 and n <= 1) or n > 2')
      .replace('n := n + 1', 'emit Before { n: n }\n    n := n * 2 - n + 1\n    emit After { n: n }');
    const graph = exportReachableGraph(source, 'Counter', { maxStates: 3 });
    expect(graph.nodes.map(n => n.state.n)).toEqual([0, 1, 2]);
    expect(graph.nodes[1].next.Step.effects).toEqual([
      { kind: 'Before', data: { n: 1 } }, { kind: 'After', data: { n: 2 } },
    ]);
    expect(graph.nodes[2].next).toEqual({});
  });
  it.each([
    ['n := 0', 'n := false', /invalid state value/],
    ['n := 0', 'other := 0', /unknown init target/],
    ['n := 0', '', /incomplete init/],
    ['n := n + 1', 'n := n - 1', /invalid state value/],
    ['n := n + 1', 'n := 9007199254740991 + 1', /invalid binary/],
    ['n := n + 1', 'n := 9007199254740992', /unsafe numeric/],
    ['n := n + 1', 'other := 0', /unknown assignment target/],
    ['n < 2', 'n', /non-boolean guard/],
    ['n < 2', 'missing', /unknown identifier/],
    ['action Step', 'action Step(limit: Nat)', /parameterized action Step is unsupported/],
  ])('rejects %s replaced by %s', (before, after, message) => {
    expect(() => exportReachableGraph(counter.replace(before, after))).toThrow(message);
  });
  it('rejects invalid state bounds and ambiguous selection', () => {
    for (const maxStates of [0, 2.25, 10001]) expect(() => exportReachableGraph(counter, undefined, { maxStates })).toThrow(/invalid state bound/);
    expect(() => exportReachableGraph(counter, 'NotCounter')).toThrow(/not uniquely found/);
    expect(() => exportReachableGraph(counter + '\n' + fixture)).toThrow(/expected one machine/);
  });
});
