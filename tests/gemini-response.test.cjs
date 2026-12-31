const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../Modulr_-_Correcteur_Email_Gemini.user.js'), 'utf8');
const email = { objet: 'Suivi de votre proposition', corps: 'Bonjour Madame,\n\nVotre devis est disponible.\n\nCordialement,' };
const candidate = (text, finishReason = 'STOP') => ({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });

function setup(responses = []) {
    const requests = [];
    const alerts = [];
    const writes = [];
    const button = { innerHTML: 'robot', disabled: false };
    const subject = { value: '', dispatchEvent() {} };
    const storage = new Map([['gemini_api_key', 'test-key']]);
    const context = vm.createContext({
        GM_getValue: (key, fallback) => storage.has(key) ? storage.get(key) : fallback,
        GM_setValue: (key, value) => storage.set(key, value),
        GM_xmlhttpRequest(request) {
            requests.push(request);
            const data = responses.shift();
            if (!data) return request.onerror();
            request.onload({ status: 200, responseText: JSON.stringify(data) });
        },
        document: {
            querySelector: selector => selector === '.gemini-correction-btn' ? button : subject,
            createElement: () => ({ style: {}, remove() {} }),
            body: { appendChild() {} }
        },
        performance, console: { debug() {} }, alert: message => alerts.push(message),
        Event: class {}, setTimeout() {}
    });
    const expose = `
        globalThis.api = { parseEmailResponse, readGeminiResponse, callGemini, replaceMessageContent,
            handleCorrection, EMBEDDED_EXAMPLES, buildExampleCandidates, clearLegacyExampleCaches, addButtonToEditor,
            mockEditor() {
                getMessageContent = () => ({ text: 'Bonjour, le devis est disponible.', context: '' });
                replaceMessageContent = (_, text) => writes.push(text);
            }
        };
    `;
    context.writes = writes;
    vm.runInContext(source.replace('    init();', expose), context);
    return { api: context.api, requests, alerts, writes, button, subject, storage, context };
}

test('valid JSON and complete Markdown envelopes decode line breaks', () => {
    const { api } = setup();
    for (const response of [JSON.stringify(email), '```json\n' + JSON.stringify(email) + '\n```']) {
        assert.equal(api.parseEmailResponse(response).corps, email.corps);
    }
});

test('malformed, truncated and wrong-shaped responses are rejected', () => {
    const { api } = setup();
    const invalid = [
        '{"objet":"Suivi", "corps":"Bonjour Madame,\\n\\nJe souhaiterais',
        'Voici le résultat : ' + JSON.stringify(email),
        'null', '[]', '{}', '"Bonjour"',
        JSON.stringify({ objet: 'Suivi', corps: '' }),
        JSON.stringify({ objet: 'Suivi', corps: 42 }),
        JSON.stringify({ objet: null, corps: 'Bonjour' }),
        JSON.stringify({ objet: 'Suivi', corps: JSON.stringify(email) })
    ];
    invalid.forEach(response => assert.throws(() => api.parseEmailResponse(response)));
});

test('all text parts are combined and thought parts excluded', () => {
    const { api } = setup();
    const text = JSON.stringify(email);
    const data = candidate('');
    data.candidates[0].content.parts = [
        { thought: true, text: 'Réflexion privée' },
        { text: text.slice(0, 30) }, { text: text.slice(30) }
    ];
    assert.equal(api.readGeminiResponse(data).corps, email.corps);
});

test('blocked, empty and incomplete candidates never pass validation', () => {
    const { api } = setup();
    for (const data of [{}, { error: { message: 'Quota' } }, candidate(''),
        candidate(JSON.stringify(email), 'MAX_TOKENS'), candidate(JSON.stringify(email), 'SAFETY'),
        { candidates: [{ finishReason: 'STOP' }] }]) {
        assert.throws(() => api.readGeminiResponse(data));
    }
});

test('invalid first response retries second model with structured output configured', async () => {
    const { api, requests } = setup([candidate('{"corps":"tronqué'), candidate(JSON.stringify(email))]);
    assert.equal((await api.callGemini('brouillon', 'consignes')).corps, email.corps);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].url, requests[1].url);
    for (const request of requests) {
        const config = JSON.parse(request.data).generationConfig;
        assert.equal(config.responseMimeType, 'application/json');
        assert.deepEqual(config.responseSchema.required, ['objet', 'corps']);
    }
});

test('two invalid responses preserve draft and subject and restore button', async () => {
    const { api, writes, alerts, subject, button, requests } = setup([candidate('{'), candidate('{')]);
    api.mockEditor();
    await api.handleCorrection();
    assert.equal(requests.length, 2);
    assert.equal(writes.length, 0);
    assert.equal(subject.value, '');
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /Correction impossible/);
    assert.equal(button.disabled, false);
    assert.equal(button.innerHTML, 'robot');
});

test('valid response updates body, fills empty subject, preserves existing subject', async () => {
    for (const existing of ['', 'Objet déjà saisi']) {
        const { api, writes, subject, alerts } = setup([candidate(JSON.stringify(email))]);
        subject.value = existing;
        api.mockEditor();
        await api.handleCorrection();
        assert.equal(writes[0], email.corps);
        assert.equal(subject.value, existing || email.objet);
        assert.equal(alerts.length, 0);
    }
});

test('plain text is HTML-escaped before editor insertion', () => {
    const { api } = setup();
    const body = { querySelector: () => null, innerHTML: '' };
    api.replaceMessageContent({ body, useFullBody: true }, 'Montant < 100 € & délai > 2 jours\n\n<script>alert(1)</script>');
    assert.equal(body.innerHTML, '<div>Montant &lt; 100 € &amp; délai &gt; 2 jours</div><div><br></div><div>&lt;script&gt;alert(1)&lt;/script&gt;</div>');
});

test('all 50 local templates match the reviewed reference and can be selected', () => {
    const { api } = setup();
    const reference = fs.readFileSync(path.join(__dirname, '../exemples-emails-anonymises.txt'), 'utf8');
    assert.equal(api.EMBEDDED_EXAMPLES, reference.replace(/\r\n/g, '\n'));
    assert.equal(api.buildExampleCandidates(api.EMBEDDED_EXAMPLES).length, 50);
    assert.doesNotMatch(source, /@connect\s+raw\.githubusercontent\.com|@require\s|@resource\s/);
});

test('both fresh installs and upgrades use only Gemini with local examples', async () => {
    for (const upgrade of [false, true]) {
        const { api, storage, requests, writes } = setup([candidate(JSON.stringify(email))]);
        const keys = ['exemples_cache', 'exemples_cache_full_v2', 'exemples_cache_generic_v3'];
        if (upgrade) {
            for (const key of keys) {
                storage.set(key, 'STALE_EXAMPLE');
                storage.set(key + '_time', Date.now());
            }
        }
        api.clearLegacyExampleCaches();
        assert.equal(storage.get('gemini_api_key'), 'test-key');
        for (const key of keys) {
            assert.ok(!storage.get(key));
            assert.ok(!storage.get(key + '_time'));
        }
        api.mockEditor();
        await api.handleCorrection();
        assert.equal(writes[0], email.corps);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].method, 'POST');
        assert.equal(new URL(requests[0].url).hostname, 'generativelanguage.googleapis.com');
        const prompt = JSON.parse(requests[0].data).contents[0].parts[0].text;
        const count = (prompt.match(/--- EXEMPLE \d+ ---/g) || []).length;
        assert.ok(count > 0 && count <= 15);
        assert.doesNotMatch(prompt, /STALE_EXAMPLE/);
    }
});

test('the editor tooltip reports the installed version when available', () => {
    const { api, context } = setup();
    const version = source.match(/@version\s+(\S+)/)[1];
    context.GM_info = { script: { version } };
    let added;
    context.document.createElement = () => ({
        setAttribute() {},
        appendChild(el) { added = el; }
    });
    const toolbar = { appendChild() {} };
    api.addButtonToEditor({ querySelector: s => s === '.tox-toolbar' ? toolbar : null });
    assert.equal(added.title, 'Corriger avec Gemini · v' + version);
});
