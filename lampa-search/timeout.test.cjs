const assert = require('node:assert/strict')
const test = require('node:test')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')

test('adds the 20 second option alongside the existing options', () => {
    const values = { parse_timeout: {15:'15', 30:'30'} }
    const script = fs.readFileSync(path.join(__dirname, '20.js'), 'utf8')
    vm.runInNewContext(script, { Lampa: { Params: { values } } })
    assert.deepEqual(values.parse_timeout, {15:'15', 20:'20', 30:'30'})
})
