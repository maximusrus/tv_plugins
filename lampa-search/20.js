(function () {
    var values = Lampa.Params && Lampa.Params.values;
    if (values && values.parse_timeout) values.parse_timeout['20'] = '20';

    var parser = Lampa.Parser;
    if (!parser || !parser.jackett || parser.get.progressive) return;
    var standard = parser.get;
    var labels = {rutracker: 'RuTracker', rutor: 'RuTor', tapochek: 'Tapochek', lostfilm: 'LostFilm'};
    var trackers = Object.keys(labels);
    var elements = new WeakMap();

    Lampa.Listener.follow('torrent', function (event) {
        if (event.type === 'render' && event.item[0]) elements.set(event.item[0], event.element);
    });

    function showStatus(slide) {
        var head = slide.component.render().find('.explorer__files-head')[0];
        if (!head) return function () {};
        var doc = head.ownerDocument;
        var bar = head.appendChild(doc.createElement('div'));
        bar.className = 'jackett-status';
        head.classList.add('jackett-head');
        // Lampa hides the entire filter header when a search has no results.
        bar.appendChild(doc.createElement('style')).textContent =
            '.jackett-head.hide{display:block!important;height:0;padding-top:0}' +
            '.jackett-head.hide .jackett-status{position:relative;top:1.5em;z-index:1}' +
            '.jackett-head.hide>:not(.jackett-status){display:none!important}' +
            '.jackett-status{display:flex;margin-bottom:.85em;pointer-events:none}' +
            '.jackett-status>div{flex:1;display:flex;justify-content:space-between;align-items:center;' +
            'padding:.48em .7em;border-radius:.55em;background:rgba(0,0,0,.32);white-space:nowrap}' +
            '.jackett-status>div+div{margin-left:.55em}' +
            '.jackett-status span{color:#ffda83;font-weight:600;margin-left:.4em}' +
            '.jackett-status .ready{color:#85eabb}' +
            '.jackett-status .failed{color:#ffa69e;font-size:.9em}';

        var states = {};
        trackers.forEach(function (name) {
            var cell = bar.appendChild(doc.createElement('div'));
            cell.textContent = labels[name];
            states[name] = cell.appendChild(doc.createElement('span'));
            states[name].textContent = 'Поиск';
        });
        slide.loader(false);
        return function (name, count) {
            states[name].className = count === null ? 'failed' : 'ready';
            states[name].textContent = count === null ? 'Нет ответа' : '✓ ' + count;
        };
    }

    parser.get = function (page, complete, error) {
        var slide = page.activity;
        var view = slide && slide.component;
        var field = Lampa.Storage.field;
        var address = String(field('jackett_url') || '').trim().replace(/\/$/, '');
        if (page.component !== 'torrents' || !view || !view.reset || !view.getFilterData ||
            field('parser_torrent_type') !== 'jackett' || field('parser_use_link') !== 'one' ||
            field('jackett_interview') !== 'all' || !/^(?:https?:\/\/)?[a-z0-9.-]+:9118$/i.test(address)) {
            return standard.apply(this, arguments);
        }

        var base = /^https?:\/\//i.test(address) ? address : 'http://' + address;
        var updateStatus = showStatus(slide);
        var pending = new Set(trackers);
        var successes = 0;
        var results = [];
        var rendered = 0;
        var closed = false;
        var refresh;
        var deadline = setTimeout(function () {
            pending.forEach(function (name) { updateStatus(name, null); });
            pending.clear();
            paint();
        }, Number(field('parse_timeout') || 20) * 1000);

        var destroy = view.destroy;
        view.destroy = function () {
            closed = true;
            clearTimeout(refresh);
            clearTimeout(deadline);
            return destroy.apply(this, arguments);
        };

        function paint() {
            clearTimeout(refresh);
            refresh = null;
            if (closed) return;
            if (!pending.size) clearTimeout(deadline);
            if (rendered && (!slide.is_started || Lampa.Controller.enabled().name !== 'content')) {
                refresh = setTimeout(paint, 250);
                return;
            }
            if (!pending.size) closed = true;
            if (!successes && closed) return error('Нет ответа от трекеров');
            if (!results.length && !closed) return;
            if (rendered && rendered === results.length) return;

            var root = view.render();
            var selected = elements.get(root.find('.torrent-item.focus')[0]);
            if (rendered) view.reset();
            page.page = 1;

            // Partial lists must not erase saved filters for trackers or seasons still loading.
            var save = view.setFilterData;
            var read = view.getFilterData;
            view.getFilterData = function () { return JSON.parse(JSON.stringify(read.call(view))); };
            view.setFilterData = function () {};
            try {
                complete({Results: results.slice()});
            } finally {
                view.getFilterData = read;
                view.setFilterData = save;
            }
            rendered = results.length;

            if (!selected) return;
            // New releases can move the focused item to another page after sorting.
            for (var i = 0; i < 15; i++) {
                var item = root.find('.torrent-item').filter(function () {
                    return elements.get(this) === selected;
                })[0];
                if (item) {
                    Lampa.Controller.collectionFocus(item, root);
                    break;
                }
                var before = page.page;
                view.next();
                if (page.page === before) break;
            }
        }

        function received(name, data) {
            if (closed || !pending.delete(name)) return;
            if (data && Array.isArray(data.Results)) {
                updateStatus(name, data.Results.length);
                successes++;
                results = results.concat(data.Results);
            } else updateStatus(name, null);
            if (!pending.size) paint();
            else if (results.length > rendered && !refresh) refresh = setTimeout(paint, 40);
        }

        trackers.forEach(function (name) {
            parser.jackett(page, base + '/part/' + name, field('jackett_key'), 0,
                function (data) { received(name, data); },
                function () { received(name, null); });
        });
    };
    parser.get.progressive = true;
})();
