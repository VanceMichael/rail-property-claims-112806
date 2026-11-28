import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { ClaimsService, createApp, loadFixtures } from '../src/index.mjs'

async function makeService(overrides = {}) {
  const fixtures = await loadFixtures()
  return new ClaimsService({
    intake: overrides.intake ?? fixtures.intake,
    claims: overrides.claims ?? fixtures.claims,
  })
}

async function startHttp(service, options = {}) {
  const server = createApp(service, options)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  return { server, base, close: () => new Promise(resolve => server.close(resolve)) }
}

async function json(base, path, options = {}) {
  const result = await fetch(base + path, options)
  const body = await result.json()
  return { status: result.status, body }
}

test('样例资料分别得出确认、冲突、在管和无主张四种状态', async () => {
  const service = await makeService()
  assert.equal(service.caseView({ tag: 'F4' }).claimStatus, 'confirmed')
  assert.equal(service.caseView({ tag: 'F5' }).claimStatus, 'confirmed')
  assert.equal(service.caseView({ tag: 'F3' }).claimStatus, 'suspended_conflict')
  assert.equal(service.caseView({ tag: 'F3' }).whereIsItNow.site, 'S4')
  assert.equal(service.caseView({ tag: 'F6' }).claimStatus, 'unclaimed')
  assert.equal(service.caseView({ tag: 'F6' }).whereIsItNow.site, 'S4')
})

test('同标签两人均待核时只暂停那一件，同主张的其它已核件仍可先办', async () => {
  const service = await makeService()
  const conflict = service.caseView({ tag: 'F3' }).conflict
  assert.equal(conflict.code, 'PENDING_CONFLICT')
  assert.deepEqual(conflict.claimants.sort(), ['P1', 'P2'])
  assert.throws(() => service.release('F3', { by: 'P1' }), { code: 'CONFLICT_HOLD' })
  assert.throws(() => service.release('F3', { by: 'P2' }), { code: 'CONFLICT_HOLD' })
  const released = service.release('F4', { by: 'P1' })
  assert.equal(released.released, true)
  assert.equal(service.caseView({ tag: 'F3' }).claimStatus, 'suspended_conflict')
})

test('认领命中只说明可能匹配，不公开其它申请人的记号、用途或联系方式', async () => {
  const service = await makeService()
  const submitted = service.submitClaim({
    key: 'NEW1',
    claimant: 'P9',
    journey: 'J10',
    tags: ['F6'],
    proofs: { F6: 'red-circle' },
    contact: 'p9@example.test',
    purpose: '取回外套',
  })
  assert.equal(submitted.matches[0].result, 'possible_match')
  assert.match(submitted.note, /可能匹配/)
  const view = service.claimView('NEW1', 'P9')
  assert.equal(view.tags[0].result, 'possible_match')
  assert.equal(view.tags[0].permit.allowed, false)
  const serialised = JSON.stringify(view)
  assert.ok(!serialised.includes('P1'))
  assert.ok(!serialised.includes('C8'))
  assert.ok(!serialised.includes('blue-square'))
  assert.ok(!serialised.includes('p9@example.test'))
  // 不能看到另一位申请人 C8 的记号或联系信息
  assert.ok(!serialised.includes('C8'))
  assert.ok(!serialised.includes('blue-square'))
})

test('认领人不能读取别人的主张', async () => {
  const service = await makeService()
  assert.throws(() => service.claimView('C8', 'P1'), { code: 'CLAIM_NOT_FOUND' })
  const own = service.claimView('C7', 'P1')
  assert.equal(own.claim.key, 'C7')
  assert.throws(() => service.withdrawClaim('C8', 'P1'), { code: 'CLAIM_NOT_FOUND' })
})

test('待核中的新决定替换旧确认后，原确认人失去许可', async () => {
  const service = await makeService()
  assert.equal(service.caseView({ tag: 'F5' }).claimStatus, 'confirmed')
  service.decide({
    key: 'DECX',
    claim: 'C9',
    tag: 'F5',
    state: 'under_review',
    at: '2026-12-14T08:00:00Z',
    replaces: 'DEC7',
  })
  assert.equal(service.caseView({ tag: 'F5' }).claimStatus, 'awaiting_review')
  assert.throws(() => service.release('F5', { by: 'P2' }), { code: 'NOT_CONFIRMED' })
})

test('撤销的委托不能领取；重发有效委托后只能领指定件', async () => {
  const service = await makeService()
  // D2 曾有效，但被 D3 撤销（D3 自身也是 revoked）
  assert.throws(
    () => service.release('F4', { by: 'D1', delegate: 'D1', claim: 'C7' }),
    { code: 'NOT_PERMIT_HOLDER' },
  )
  const permits = service.permitView('D1')
  assert.deepEqual(permits.permits, [])
  service.delegate({
    key: 'DX',
    claim: 'C7',
    delegate: 'D1',
    tags: ['F4'],
    state: 'valid',
    at: '2026-12-20T08:00:00Z',
  })
  const scoped = service.permitView('D1')
  assert.equal(scoped.permits.length, 1)
  assert.equal(scoped.permits[0].tag, 'F4')
  assert.equal(scoped.permits[0].allowed, true)
  const serialised = JSON.stringify(scoped)
  assert.ok(!serialised.includes('P1'))
  // 代理人只能领指定件，不能领同主张的其它件
  assert.throws(
    () => service.release('F3', { by: 'D1', delegate: 'D1', claim: 'C7' }),
    { code: 'CONFLICT_HOLD' },
  )
  // 代理人视图只显示指定件，不含主张人联系方式和其它申请人记号
  const delegateView = service.delegateView('C7', 'D1')
  assert.deepEqual(delegateView.claim.tags, ['F4'])
  assert.equal(delegateView.tags.length, 1)
  assert.equal(delegateView.tags[0].tag, 'F4')
  const delegateText = JSON.stringify(delegateView)
  assert.ok(!delegateText.includes('P1'))
  assert.ok(!delegateText.includes('blue-square'))
  assert.ok(!delegateText.includes('side-zip'))
  const shipment = service.createShipment({
    tracking: 'RCS',
    tags: ['F4'],
    address: '测试地址',
    recipient: 'D1',
  })
  assert.equal(shipment.tracking, 'RCS')
  // 未取得当前保管点确认时不能交承运
  assert.throws(
    () => service.dispatch('F4', { site: 'S2', destination: 'CARRIER', tracking: 'RCS' }),
    { code: 'SITE_RELEASE_NOT_CONFIRMED' },
  )
  service.confirmSiteRelease('RCS', 'F4', { site: 'S2', by: 'S2-staff' })
  const ready = service.shippingReadiness('RCS', 'F4')
  assert.equal(ready.ready, true)
  service.dispatch('F4', {
    site: 'S2',
    destination: 'CARRIER',
    tracking: 'RCS',
    at: '2026-12-21T08:00:00Z',
  })
  // 已交承运后，同一路径不能再由代理人站内领走
  assert.throws(
    () => service.release('F4', { by: 'D1', delegate: 'D1', claim: 'C7' }),
    { code: 'NOT_AT_STATION' },
  )
  // 承运退回且站方实收后，代理人凭委托领取
  service.confirmSiteRelease('RCS', 'F4', { site: 'S2', by: 'S2-staff' })
  service.recordCarrierReport('RCS', {
    tracking: 'RCS',
    tags: ['F4'],
    state: 'returned_to_site',
    site: 'S2',
  })
  service.receive('F4', { site: 'S2', tracking: 'RCS', at: '2026-12-22T08:00:00Z' })
  const receipt = service.release('F4', { by: 'D1', delegate: 'D1', claim: 'C7' })
  assert.equal(receipt.kind, 'delegate')
  assert.equal(receipt.to, 'D1')
  assert.ok(receipt.receipt.ref)
})

test('发件只回报离站，收件必须由接到站另行确认；期间不能领取', async () => {
  const service = await makeService()
  const sent = service.dispatch('F6', {
    site: 'S4',
    destination: 'S1',
    transfer: 'TRX',
    at: '2026-12-15T08:00:00Z',
  })
  assert.equal(sent.event.site, 'S4')
  assert.equal(service.caseView({ tag: 'F6' }).whereIsItNow.party, 'in_transit')
  assert.equal(service.caseView({ tag: 'F6' }).whereIsItNow.from, 'S4')
  const received = service.receive('F6', {
    site: 'S1',
    transfer: 'TRX',
    at: '2026-12-15T09:00:00Z',
  })
  assert.equal(received.event.site, 'S1')
  assert.equal(service.caseView({ tag: 'F6' }).whereIsItNow.site, 'S1')
  // 发出方不能自行宣称对方已收件
  assert.throws(
    () => service.receive('F6', { site: 'S1', at: '2026-12-15T09:00:00Z' }),
    { code: 'TAG_ALREADY_AT_SITE' },
  )
})

test('承运人揽收后即使决定被撤销，也按在途拦件，不能同时在站内领取', async () => {
  const service = await makeService()
  service.recordCarrierReport('RC7', { tracking: 'RC7', tags: ['F4'], state: 'collected' })
  assert.equal(service.caseView({ tag: 'F4' }).whereIsItNow.party, 'carrier')
  assert.throws(() => service.release('F4', { by: 'P1' }), { code: 'CARRIER_CUSTODY' })
  service.decide({
    key: 'DREV',
    claim: 'C7',
    tag: 'F4',
    state: 'revoked',
    at: '2026-12-14T12:00:00Z',
    replaces: 'DEC4',
  })
  assert.throws(() => service.release('F4', { by: 'P1' }), { code: 'CARRIER_CUSTODY' })
  const intercept = service.intercept('RC7', { reason: '认领权撤回' })
  assert.equal(intercept.tracking, 'RC7')
  // 承运人退站报告不能代替站方实收
  service.recordCarrierReport('RC7', {
    tracking: 'RC7',
    tags: ['F4'],
    state: 'returned_to_site',
    site: 'S2',
  })
  assert.throws(() => service.release('F4', { by: 'P1' }), { code: 'CARRIER_CUSTODY' })
  service.receive('F4', { site: 'S2', tracking: 'RC7' })
  // 许可已被撤销，站方收妥也不能直接交付
  assert.throws(() => service.release('F4', { by: 'P1' }), { code: 'NOT_CONFIRMED' })
})

test('承运拆件只在承运确认且站方实收后恢复那一件，同包其它件继续按地址交付', async () => {
  const service = await makeService()
  service.recordCarrierReport('RC8', {
    tracking: 'RC8',
    tags: ['F3', 'F5'],
    state: 'collected',
    observedAt: '2026-12-13T08:30:00Z',
  })
  for (const tag of ['F3', 'F5']) {
    assert.equal(service.caseView({ tag }).whereIsItNow.party, 'carrier')
  }
  service.shipments.setDelivery('RC8', {
    address: '某地 1 号',
    recipient: 'P2',
    tags: ['F5'],
  })
  const split = service.requestSplit('RC8', ['F3'])
  assert.equal(split.state, 'requested')
  service.recordCarrierReport('RC8', {
    tracking: 'RC8',
    tags: ['F3', 'F5'],
    state: 'partly_returned',
    returned: [{ tag: 'F3', site: 'S4' }],
    onWay: ['F5'],
    observedAt: '2026-12-13T11:05:00Z',
  })
  // F3 尚未站方实收，仍不能领
  assert.equal(service.shipments.carrierHolds('F3').state, 'return_reported_awaiting_station_receipt')
  assert.throws(() => service.release('F3', { by: 'P1' }), { code: 'CARRIER_CUSTODY' })
  // F5 仍在途，按承诺地址继续
  assert.equal(service.shipments.carrierHolds('F5').state, 'on_way')
  assert.equal(service.shippingReadiness('RC8', 'F5').delivery.address, '某地 1 号')
  service.receive('F3', { site: 'S4', tracking: 'RC8', at: '2026-12-13T11:20:00Z' })
  assert.equal(service.shipments.carrierHolds('F3'), null)
  assert.equal(service.shipments.splitRestored('RC8', 'F3'), true)
  // F3 自身仍有待核冲突，恢复后也只进入暂停而不是直接交付
  assert.throws(() => service.release('F3', { by: 'P1' }), { code: 'CONFLICT_HOLD' })
})

test('承运人报告退回别的站时，新保管站不能凭认领凭据直接收件', async () => {
  const service = await makeService()
  service.recordCarrierReport('RC8', {
    tracking: 'RC8',
    tags: ['F3', 'F5'],
    state: 'partly_returned',
    returned: [{ tag: 'F5', site: 'S4' }],
    observedAt: '2026-12-13T11:05:00Z',
  })
  assert.throws(
    () => service.receive('F5', { site: 'S1', tracking: 'RC8' }),
    { code: 'CARRIER_RETURN_SITE_MISMATCH' },
  )
})

test('在途乘客改自取地点，新站明确接收后才生效；承运退回站不能由凭据推断', async () => {
  const service = await makeService()
  service.recordCarrierReport('RC8', {
    tracking: 'RC8',
    tags: ['F3', 'F5'],
    state: 'collected',
    observedAt: '2026-12-13T08:30:00Z',
  })
  const change = service.requestPickupSiteChange('F5', {
    claim: 'C9',
    claimant: 'P2',
    toSite: 'S4',
    at: '2026-12-13T09:00:00Z',
  })
  assert.equal(change.state, 'requested')
  assert.throws(
    () => service.release('F5', { by: 'P2' }),
    { code: 'CARRIER_CUSTODY' },
  )
  service.acceptPickupSiteChange(change.id, {
    by: 'S4-staff',
    site: 'S4',
    at: '2026-12-13T09:10:00Z',
  })
  assert.equal(service.pickupChangeFor('F5').state, 'accepted')
  // 承运人报告退回 S4 也只改变承运状态，必须由 S4 实收
  service.recordCarrierReport('RC8', {
    tracking: 'RC8',
    tags: ['F3', 'F5'],
    state: 'partly_returned',
    returned: [{ tag: 'F5', site: 'S4' }],
    observedAt: '2026-12-13T11:05:00Z',
  })
  assert.throws(() => service.release('F5', { by: 'P2' }), { code: 'CARRIER_CUSTODY' })
  service.receive('F5', { site: 'S4', tracking: 'RC8', at: '2026-12-13T11:30:00Z' })
  const receipt = service.release('F5', { by: 'P2' })
  assert.equal(receipt.site, 'S4')
  assert.equal(service.pickupChangeFor('F5').state, 'completed')
})

test('未核实凭据的配套不合并，不因相似描述自动成组', async () => {
  const service = await makeService()
  const pair = service.pairs.get('link-1')
  assert.equal(pair.verified, false)
  assert.throws(() => service.releaseGroup('link-1', { by: 'P1' }), { code: 'PAIR_NOT_VERIFIED' })
  // 两个标签仍各自有独立状态与许可
  assert.equal(service.caseView({ tag: 'F3' }).claimStatus, 'suspended_conflict')
  assert.equal(service.caseView({ tag: 'F4' }).claimStatus, 'confirmed')
  // 核实后，F3 的冲突仍只暂停 F3，不能整组交付
  service.pairs.verify('link-1', { evidence: '一段共同包装凭据' })
  assert.throws(() => service.releaseGroup('link-1', { by: 'P1' }), { code: 'CONFLICT_HOLD' })
  const f4 = service.release('F4', { by: 'P1' })
  assert.equal(f4.tag, 'F4')
})

test('已核实配套的整组领取必须组内每件确认给同一主张且在同一站', async () => {
  const service = await makeService()
  const pair = service.pairs.add({
    key: 'G1',
    tags: ['F4', 'F5'],
    verified: true,
    evidence: '同一包装箱封条记录',
  })
  assert.equal(pair.verified, true)
  // F4 属于 C7，F5 属于 C9，不能整组领
  assert.throws(() => service.releaseGroup('G1', { by: 'P1' }), { code: 'GROUP_NOT_SAME_CLAIM' })
  // 重叠核实要显式确认，避免把相似描述合并成新号码
  assert.throws(
    () => service.pairs.add({ key: 'G2', tags: ['F4', 'F6'], verified: true, evidence: '相似颜色' }),
    { code: 'PAIR_TAG_ALREADY_VERIFIED' },
  )
})

test('代理许可被撤销后不能再用旧委托领取', async () => {
  const service = await makeService()
  service.delegate({
    key: 'D10',
    claim: 'C7',
    delegate: 'D1',
    tags: ['F4'],
    state: 'valid',
    at: '2026-12-20T08:00:00Z',
  })
  assert.equal(service.permitView('D1').permits[0].allowed, true)
  service.delegate({
    key: 'D11',
    claim: 'C7',
    delegate: 'D1',
    tags: [],
    state: 'revoked',
    at: '2026-12-20T09:00:00Z',
    replaces: 'D10',
  })
  assert.deepEqual(service.permitView('D1').permits, [])
  assert.throws(
    () => service.release('F4', { by: 'D1', delegate: 'D1', claim: 'C7' }),
    { code: 'NOT_PERMIT_HOLDER' },
  )
})

test('寄回物主前必须有当前保管点可交付确认与地址', async () => {
  const service = await makeService()
  const before = service.shippingReadiness('RC7', 'F4')
  assert.equal(before.ready, false)
  assert.deepEqual(before.issues.map(issue => issue.code).sort(), [
    'NO_DELIVERY_COMMITMENT',
    'SITE_RELEASE_NOT_CONFIRMED',
  ])
  // 未确认物主的主张不能寄回
  service.registry.addClaim({
    key: 'C-UNCONFIRMED',
    claimant: 'PX',
    journey: 'J9',
    tags: ['F4'],
    proofs: { F4: 'side-zip' },
  })
  assert.equal(service.shippingReadiness('RC7', 'F4').issues.some(
    issue => issue.code === 'NOT_CONFIRMED',
  ), false)
  service.shipments.setDelivery('RC7', { address: '某地 2 号', recipient: 'P1' })
  assert.equal(service.shippingReadiness('RC7', 'F4').ready, false)
  service.confirmSiteRelease('RC7', 'F4', { site: 'S2', by: 'S2-staff' })
  const ready = service.shippingReadiness('RC7', 'F4')
  assert.equal(ready.ready, true)
  assert.equal(ready.siteRelease.site, 'S2')
  // 一个承运单的站点确认只对登记过的标签和站点有效
  assert.throws(
    () => service.confirmSiteRelease('RC7', 'F5', { site: 'S2', by: 'S2-staff' }),
    { code: 'TAG_OUTSIDE_SHIPMENT' },
  )
})

test('HTTP 接口按身份隔离，并可直接办理领取', async () => {
  const service = await makeService({ claims: [] })
  service.registry.addClaim({
    key: 'C-HTTP',
    claimant: 'P1',
    journey: 'J9',
    tags: ['F4'],
    proofs: { F4: 'side-zip' },
  })
  service.registry.addDecision({
    key: 'D-HTTP',
    claim: 'C-HTTP',
    tag: 'F4',
    state: 'confirmed',
    at: '2026-12-20T08:00:00Z',
  })
  const { close, base } = await startHttp(service, { staffToken: 'secret' })
  try {
    const noStaff = await json(base, '/api/cases')
    assert.equal(noStaff.status, 403)
    const cases = await json(base, '/api/cases', { headers: { 'x-staff-token': 'secret' } })
    assert.equal(cases.status, 200)
    assert.ok(cases.body.cases.some(item => item.tag === 'F4'))
    const own = await json(base, '/api/claims/C-HTTP', { headers: { 'x-claimant': 'P1' } })
    assert.equal(own.status, 200)
    const other = await json(base, '/api/claims/C-HTTP', { headers: { 'x-claimant': 'P2' } })
    assert.equal(other.status, 404)
    const release = await json(base, '/api/objects/F4/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claimant': 'P1' },
      body: JSON.stringify({ by: 'P1' }),
    })
    assert.equal(release.status, 200)
    const spoof = await json(base, '/api/objects/F4/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claimant': 'P2' },
      body: JSON.stringify({ by: 'P1' }),
    })
    assert.equal(spoof.status, 403)
    assert.equal(release.body.released, true)
    const view = await json(base, '/api/claims/C-HTTP', { headers: { 'x-claimant': 'P1' } })
    assert.equal(view.body.tags[0].result, 'released')
    assert.equal(view.body.releases.length, 1)
    assert.equal(view.body.releases[0].receipt.ref, release.body.receipt.ref)
  } finally {
    await close()
  }
})

test('HTTP 失物台登记新实物并保管私密识别点', async () => {
  const service = await makeService()
  const { close, base } = await startHttp(service, { staffToken: 'secret' })
  try {
    const created = await json(base, '/api/objects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-staff-token': 'secret' },
      body: JSON.stringify({
        tag: 'F11',
        site: 'S1',
        kind: 'case',
        journey: 'J11',
        keyPrivate: 'hidden-mark',
        foundLocation: '3 号车门内侧',
      }),
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.custody.keyOnFile, true)
    assert.equal(created.body.custody.keyPrivate, undefined)
    assert.equal(created.body.object.found.location, '3 号车门内侧')
    const detail = await json(base, '/api/objects/F11', {
      headers: { 'x-staff-token': 'secret' },
    })
    assert.equal(detail.body.custody.keyPrivate, undefined)
    assert.ok(!JSON.stringify(detail.body).includes('hidden-mark'))
  } finally {
    await close()
  }
})
