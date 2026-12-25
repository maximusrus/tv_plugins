const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

function fixture() {
    const urls = [], calls = {}, frames = [], errors = []
    const fields = {
        parser_torrent_type:'jackett', parser_use_link:'one', jackett_interview:'all',
        jackett_url:'search.example.org:9118', parse_timeout:'20'
    }
    function element() {
        return {
            children: [], ownerDocument:{createElement:element},
            appendChild(child) { this.children.push(child); return child },
            classList:{add() {}}
        }
    }
    const header = element()
    const view = {
        reset() {}, next() {}, destroy() {}, setFilterData() {}, getFilterData() { return {} },
        render() { return { find(selector) { return selector === '.explorer__files-head' ? [header] : [] } } }
    }
    const page = { component:'torrents', activity:{component:view, is_started:true, loader() {}} }
    const Lampa = {
        Activity:{ active:()=>page }, Storage:{field:key=>fields[key]},
        Controller:{ enabled:()=>({name:'content'}) }, Listener:{follow(){},remove(){}},
        Parser:{
            get() { frames.push('standard') },
            jackett(params, url, key, rank, success, fail) {
                urls.push(url)
                calls[url.split('/').pop()] = {
                    ok: (...titles)=>success({ Results: titles.map(Title=>({Title})) }),
                    fail: ()=>fail('unavailable')
                }
            }
        }
    }
    const context = { Lampa, setTimeout, clearTimeout }
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '20.js'),'utf8'), context)
    function start() {
        Lampa.Parser.get(page, data=>frames.push(Array.from(data.Results, r=>r.Title)), err=>errors.push(err))
    }
    function statuses() {
        const bar = header.children.find(child => child.className === 'jackett-status')
        return bar.children.filter(child => child.children.length).map(child => child.children.at(-1).textContent)
    }
    return {urls, calls, frames, errors, view, fields, start, Lampa, statuses}
}

test('status distinguishes empty responses, errors and timeouts and ignores duplicates', async () => {
    const f = fixture()
    f.fields.parse_timeout = '0.08'
    f.start()
    assert.deepEqual(f.statuses(), Array(4).fill('Поиск'))
    f.calls.rutor.ok('A','B')
    f.calls.rutor.fail()
    f.calls.tapochek.ok()
    f.calls.lostfilm.fail()
    assert.deepEqual(f.statuses(), ['Поиск','✓ 2','✓ 0','Нет ответа'])
    await delay(120)
    f.calls.rutracker.ok('late')
    assert.deepEqual(f.statuses(), ['Нет ответа','✓ 2','✓ 0','Нет ответа'])
    assert.deepEqual(f.frames, [['A','B']])
})

test('renders first nonempty response then merges later results despite failures', async () => {
    const f = fixture()
    f.start()
    assert.deepEqual(Object.keys(f.calls).sort(), ['lostfilm','rutor','rutracker','tapochek'])
    f.calls.rutor.ok()
    assert.deepEqual(f.frames, [])
    f.calls.tapochek.ok('First')
    await delay(100)
    assert.deepEqual(f.frames, [['First']])
    f.calls.lostfilm.fail()
    f.calls.rutracker.ok('Second')
    await delay(100)
    assert.deepEqual(f.frames.at(-1), ['First','Second'])
    assert.deepEqual(f.errors, [])
})

test('does not publish late replies after navigating back', async () => {
    const f = fixture()
    f.start()
    f.view.destroy()
    for (const c of Object.values(f.calls)) c.ok('Late')
    await delay(100)
    assert.deepEqual(f.frames, [])
})

test('all failures report one error, successful empty response is distinct', async () => {
    for (const empty of [true, false]) {
        const f = fixture()
        f.start()
        for (const c of Object.values(f.calls)) empty ? c.ok() : c.fail()
        await delay(100)
        assert.equal(f.errors.length, empty ? 0 : 1)
        assert.deepEqual(f.frames, empty ? [[]] : [])
    }
})

test('other servers still use the standard parser', () => {
    const f = fixture()
    f.fields.jackett_url = 'other.example'
    f.start()
    assert.deepEqual(f.frames, ['standard'])
})

test('third tracker appears before the slow fourth tracker, deferring during menus', async () => {
    const f = fixture()
    f.start()
    f.calls.tapochek.ok('A')
    await delay(90)
    f.calls.rutor.ok('B')
    await delay(90)
    const second = f.frames.at(-1)
    f.Lampa.Controller.enabled = ()=>({name:'select'})
    f.calls.rutracker.ok('C')
    await delay(90)
    const inMenu = f.frames.at(-1)
    f.Lampa.Controller.enabled = ()=>({name:'content'})
    await delay(300)
    const third = f.frames.at(-1)
    f.calls.lostfilm.fail()
    assert.deepEqual(second, ['A','B'])
    assert.deepEqual(inMenu, ['A','B'])
    assert.deepEqual(third, ['A','B','C'])
})

test('deadline closes the search without overwriting earlier results', async () => {
    const f = fixture()
    f.fields.parse_timeout = '0.08'
    f.start()
    f.calls.tapochek.ok('ready')
    await delay(130)
    f.calls.rutracker.ok('too late')
    assert.deepEqual(f.frames, [['ready']])
    assert.deepEqual(f.errors, [])
})

test('uses the configured Lampa address for every tracker', () => {
    for (const [address, expected] of [
        ['search.example.org:9118', 'http://search.example.org:9118'],
        ['http://192.0.2.10:9118/', 'http://192.0.2.10:9118'],
        ['https://media.example.org:9118', 'https://media.example.org:9118']
    ]) {
        const f = fixture()
        f.fields.jackett_url = address
        f.start()
        f.view.destroy()
        assert.equal(f.urls.length, 4)
        assert.deepEqual(f.urls, Object.keys(f.calls).map(id => expected + '/part/' + id))
    }
})

test('direct Jackett and unrelated endpoints keep the standard parser', () => {
    for (const address of ['media.example.org:9117', 'https://example.org/path:9118', '']) {
        const f = fixture()
        f.fields.jackett_url = address
        f.start()
        f.view.destroy()
        assert.deepEqual(f.frames, ['standard'])
        assert.deepEqual(f.urls, [])
    }
})
