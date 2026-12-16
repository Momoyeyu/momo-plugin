import test from 'node:test';
import assert from 'node:assert/strict';
import { createMinecraftAdapter } from '../src/minecraft-adapter.mjs';

const permission = {world:'fixture', account:'fixture-player', activityEpoch:1};
// A synthetic 80 x 40 PNG. The odd source drops the extra edge pixel on the right/bottom.
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAAAoCAIAAADmAupWAAAAaElEQVR4nO3ZwQnAMBTDUH3R/VdOd2iggarvbvDR4Fm0SIzESIzESIzESIzESMy1Ex7O7LTFPM5KjMRIjMRIjMRIjMRIjMRIjMRIjMRIjMRIjMRIzPzv4cdJjMRIjMRIjMRIjKcLvO0Gpj4ET+d97n8AAAAASUVORK5CYII=';
const region = {sourceWidth:321, sourceHeight:161, x:80, y:40, width:160, height:80, encodedWidth:80, encodedHeight:40};

function fixture(protocol = 1, override = {}) {
  const calls = [];
  let allowed = true;
  const adapter = createMinecraftAdapter({
    now: () => 1000,
    authorize: async () => allowed,
    transport: {request: async command => {
      calls.push(command);
      const reply = {epoch:command.epoch, world:command.world, account:command.account};
      if (command.type === 'stop') return {...reply, stopped:true, heldControls:0};
      if (command.type === 'capabilities') return {...reply, taskProtocol:1, skills:[],
        ...(protocol === null ? {} : {centerFrameProtocol:protocol})};
      return {...reply, observedAt:1000, frame:png, pixelsCaptured:true,
        ...(command.centerMaxEdge ? {frameRegion:region} : {}), ...override};
    }},
  });
  return {adapter, calls, revoke: () => { allowed = false; }};
}

test('native center uses a negotiated, bounded crop with unchanged PNG bytes', async () => {
  const {adapter, calls, revoke} = fixture();
  await adapter.capabilities(permission);
  const result = await adapter.observe(permission, true, 80);
  assert.equal(calls.at(-1).centerMaxEdge, 80);
  assert.equal(result.frame, png);
  assert.deepEqual(result.frameRegion, region);
  assert.equal((await adapter.observe(permission)).frame, png);
  assert.equal(calls.at(-1).centerMaxEdge, undefined);
  const facts = await adapter.observe(permission, false);
  assert.equal(calls.at(-1).frame, false);
  assert.equal(calls.at(-1).centerMaxEdge, undefined);
  assert.equal('frame' in facts, false);
  revoke();
  await assert.rejects(adapter.observe(permission, true, 80), /revoked/);
  assert.equal(calls.filter(c => c.type === 'observe').length, 3);
});

test('old bridges and different worlds cannot receive a crop request', async () => {
  for (const protocol of [null, 0, true, '1', 2]) {
    const {adapter, calls} = fixture(protocol);
    await adapter.capabilities(permission);
    await assert.rejects(adapter.observe(permission, true, 80), /Unsupported/);
    assert.equal(calls.length, 1);
    assert.equal((await adapter.observe(permission)).frame, png);
  }
  const {adapter, calls} = fixture();
  await adapter.capabilities(permission);
  await assert.rejects(adapter.observe({...permission, world:'other'}, true, 80), /Unsupported/);
  await assert.rejects(adapter.observe({...permission, account:'other'}, true, 80), /Unsupported/);
  for (const edge of [null, false, 0, 1.5, 769, Infinity, '80', {x:1}])
    await assert.rejects(adapter.observe(permission, true, edge), /Invalid/);
  await assert.rejects(adapter.observe(permission, false, 80), /Invalid/);
  assert.equal(calls.length, 1);
});

test('invalid geometry or PNG dimensions cannot become a usable observation', async () => {
  for (const override of [
    {frameRegion:null}, {frameRegion:{...region,x:79}}, {frameRegion:{...region,height:82}},
    {frameRegion:{...region,sourceWidth:16385}}, {frameRegion:{...region,encodedWidth:160}},
    {frameRegion:{...region,encodedHeight:39}}, {pixelsCaptured:false}, {frame:png.slice(0, 40)},
    {frameRegion:{sourceWidth:160,sourceHeight:160,x:40,y:40,width:80,height:80,encodedWidth:80,encodedHeight:80}},
  ]) {
    const {adapter, calls} = fixture(1, override);
    await adapter.capabilities(permission);
    await assert.rejects(adapter.observe(permission, true, 80), /Invalid Minecraft center frame/);
    assert.equal(calls.at(-1).type, 'stop');
    assert.equal(adapter.status().stopVerified, true);
  }
});
