import { describe,it,expect } from "vitest";
import { illustrativeHydrogenGasRequest,HYDROGEN_GAS_OPERATOR_ID } from "@shared/atomic-response/hydrogen-gas";
import { physicsCalculationRequestSchema,PHYSICS_CALCULATION_INPUT_JSON_SCHEMA } from "@shared/atomic-response/calculate";
import { physicsV2JsonSchema } from "@shared/physics-glyphs/scenario-v2-contracts";
import { callWorkstationGatewayCapability } from "../registry";
import { callAccountAuthorizedWorkstationGatewayCapability } from "../account-policy";
import { HELIX_USER_ACCOUNT_POLICY,HELIX_SIGNED_OUT_ACCOUNT_POLICY } from "@shared/helix-account-session";
import { physicsGlyphManifests } from "../physics-glyphs";
const args=()=>({operatorId:HYDROGEN_GAS_OPERATOR_ID,operatorVersion:"1",request:illustrativeHydrogenGasRequest()});
describe("fixed ordinary-account hydrogen calculation gateway",()=>{
  it("preserves every bounded operator branch inside the provider object envelope",()=>{
    const generated=physicsV2JsonSchema(physicsCalculationRequestSchema);
    const manifest=physicsGlyphManifests.find(m=>m.action_id==="calculate")!;
    expect(manifest.input_schema).toBe(PHYSICS_CALCULATION_INPUT_JSON_SCHEMA);
    expect(manifest.input_schema).toMatchObject({type:"object",additionalProperties:false,
      required:["operatorId","operatorVersion","request"]});
    expect(manifest.input_schema.oneOf).toEqual(generated.oneOf);
    const leaves=(schema:Record<string,unknown>):Record<string,unknown>[]=>
      Array.isArray(schema.oneOf)?schema.oneOf.flatMap(branch=>leaves(branch as Record<string,unknown>)):[schema];
    const branches=leaves(generated);
    expect(branches).toHaveLength(4);
    for(const branch of branches){
      expect(branch).toMatchObject({type:"object",additionalProperties:false});
      expect(Object.keys(branch.properties as object).sort()).toEqual(["operatorId","operatorVersion","request"]);
      expect([...(branch.required as string[])].sort()).toEqual(["operatorId","operatorVersion","request"]);
      expect((branch.properties as Record<string,unknown>).request).toMatchObject({type:"object"});
    }
  });
  it("executes without a connected client and returns nonterminal replayable evidence",async()=>{
    const r=await callWorkstationGatewayCapability({capabilityId:"physics-glyphs.calculate",mode:"read",accountType:"user",arguments:args()});expect(r.ok).toBe(true);
    expect(r.observation).toMatchObject({calculationExecuted:true,result:{status:"calculated",empirical:false,certified:false},evidence:{operatorId:HYDROGEN_GAS_OPERATOR_ID,operatorVersion:"1"},assistant_answer:false,terminal_eligible:false});expect(r.terminal_eligible).toBe(false);
  });
  it("uses the actual account-policy wrapper, preserving ordinary access and explicit denial",async()=>{
    const context={session_id:"model-session",profile_id:"model-user",trusted_account_session:true,account_session:null,account_policy:HELIX_USER_ACCOUNT_POLICY};
    for(const policy of [HELIX_USER_ACCOUNT_POLICY,HELIX_SIGNED_OUT_ACCOUNT_POLICY]){const r=await callAccountAuthorizedWorkstationGatewayCapability({accountContext:{...context,account_policy:policy},requestedMode:"read",requestedRuntime:"codex",capabilityId:"physics-glyphs.calculate",arguments:args()});expect(r.status_code).toBe(200);expect(r.body.ok).toBe(true);}
    const denied=await callAccountAuthorizedWorkstationGatewayCapability({accountContext:{...context,account_policy:{...HELIX_USER_ACCOUNT_POLICY,locked_workstation_capabilities:["physics-glyphs.calculate"]}},requestedMode:"read",requestedRuntime:"codex",capabilityId:"physics-glyphs.calculate",arguments:args()});expect(denied.status_code).toBe(403);
  });
  it("distinguishes domain gaps from fabricated results and rejects executors, keys and profile spoofing",async()=>{
    const q=args();q.request.wavelengthVacuumM=1e-6;const r=await callWorkstationGatewayCapability({capabilityId:"physics-glyphs.calculate",mode:"read",accountType:"user",arguments:q});expect(r.observation).toMatchObject({calculationExecuted:true,result:{status:"unsupported",values:{}},evidence:null});
    for(const bad of [{...args(),code:"fetch('/secret')"},{...args(),profileId:"other"},{...args(),operatorId:"custom.python"},{...args(),request:{...args().request,file:"C:/private"}}]){expect(physicsCalculationRequestSchema.safeParse(bad).success).toBe(false);const v=await callWorkstationGatewayCapability({capabilityId:"physics-glyphs.calculate",mode:"read",accountType:"user",arguments:bad});expect(v.ok).toBe(false);}
    expect(physicsGlyphManifests.find(m=>m.action_id==="calculate")).toMatchObject({mode:"read",mutating:false,shell_access:false,code_mutation:false,terminal_eligible:false});
  });
});
