(function () {
  var ELECTION_MIN = 150, ELECTION_MAX = 300, HEARTBEAT = 50, LATENCY_MIN = 15, LATENCY_MAX = 25, MAX_ENTRIES = 12;

  function createSimulation(nodeCount, randomSource) {
    var random = randomSource || Math.random;
    var simulation = { now: 0, nodes: [], messages: [], nodeCount: nodeCount };
    var majority = Math.floor(nodeCount / 2) + 1;

    function between(low, high) { return low + random() * (high - low); }
    function resetDeadline(node) { node.electionDeadline = simulation.now + between(ELECTION_MIN, ELECTION_MAX); }
    function lastIndex(node) { return node.log.length - 1; }
    function lastTerm(node) { return node.log[node.log.length - 1].term; }

    function freshNode(id) {
      var node = { id: id, up: true, role: 'follower', term: 0, votedFor: -1, log: [{ term: 0 }], commitIndex: 0,
        lastLeaderContact: -Infinity, votes: 0, preVotes: 0, preVoteTerm: -1, nextIndex: [], matchIndex: [], heartbeatDue: 0 };
      resetDeadline(node);
      return node;
    }

    function send(from, to, type, body) {
      simulation.messages.push({ from: from, to: to, type: type, body: body, sentAt: simulation.now,
        deliverAt: simulation.now + between(LATENCY_MIN, LATENCY_MAX) });
    }

    function broadcast(node, type, makeBody) {
      for (var peer = 0; peer < nodeCount; peer++) if (peer !== node.id) send(node.id, peer, type, makeBody(peer));
    }

    function becomeFollower(node, term) {
      if (term > node.term) { node.term = term; node.votedFor = -1; }
      node.role = 'follower';
      node.preVoteTerm = -1;
    }

    function logUpToDate(node, body) {
      return body.lastTerm > lastTerm(node) || (body.lastTerm === lastTerm(node) && body.lastIndex >= lastIndex(node));
    }

    function startPreVote(node) {
      resetDeadline(node);
      node.preVoteTerm = node.term + 1;
      node.preVotes = 1;
      broadcast(node, 'preVote', function () { return { term: node.term + 1, lastIndex: lastIndex(node), lastTerm: lastTerm(node) }; });
    }

    function campaign(node) {
      node.role = 'candidate';
      node.term++;
      node.votedFor = node.id;
      node.votes = 1;
      node.preVoteTerm = -1;
      resetDeadline(node);
      broadcast(node, 'vote', function () { return { term: node.term, lastIndex: lastIndex(node), lastTerm: lastTerm(node) }; });
    }

    function becomeLeader(node) {
      node.role = 'leader';
      for (var peer = 0; peer < nodeCount; peer++) { node.nextIndex[peer] = node.log.length; node.matchIndex[peer] = 0; }
      node.heartbeatDue = simulation.now;
    }

    function sendHeartbeats(node) {
      node.heartbeatDue = simulation.now + HEARTBEAT;
      broadcast(node, 'append', function (peer) {
        var previous = node.nextIndex[peer] - 1;
        return { term: node.term, previousIndex: previous, previousTerm: node.log[previous].term,
          entries: node.log.slice(previous + 1), leaderCommit: node.commitIndex };
      });
    }

    function advanceCommit(leader) {
      for (var index = lastIndex(leader); index > leader.commitIndex; index--) {
        if (leader.log[index].term !== leader.term) break;
        var holders = 1;
        for (var peer = 0; peer < nodeCount; peer++) if (peer !== leader.id && leader.matchIndex[peer] >= index) holders++;
        if (holders >= majority) { leader.commitIndex = index; break; }
      }
    }

    var handlers = {
      preVote: function (node, from, body) {
        var heardLeader = simulation.now - node.lastLeaderContact < ELECTION_MIN;
        var granted = node.role !== 'leader' && !heardLeader && body.term > node.term && logUpToDate(node, body);
        send(node.id, from, 'preVoteReply', { term: node.term, granted: granted, forTerm: body.term });
      },
      preVoteReply: function (node, from, body) {
        if (body.term > node.term) return becomeFollower(node, body.term);
        if (!body.granted || node.role === 'leader' || node.preVoteTerm !== body.forTerm || node.term !== body.forTerm - 1) return;
        if (++node.preVotes === majority) campaign(node);
      },
      vote: function (node, from, body) {
        if (body.term > node.term) becomeFollower(node, body.term);
        var granted = body.term === node.term && (node.votedFor === -1 || node.votedFor === from) && logUpToDate(node, body);
        if (granted) { node.votedFor = from; resetDeadline(node); }
        send(node.id, from, 'voteReply', { term: node.term, granted: granted });
      },
      voteReply: function (node, from, body) {
        if (body.term > node.term) return becomeFollower(node, body.term);
        if (node.role !== 'candidate' || body.term !== node.term || !body.granted) return;
        if (++node.votes === majority) becomeLeader(node);
      },
      append: function (node, from, body) {
        if (body.term < node.term) return send(node.id, from, 'appendReply', { term: node.term, success: false });
        becomeFollower(node, body.term);
        node.lastLeaderContact = simulation.now;
        resetDeadline(node);
        if (body.previousIndex > lastIndex(node) || node.log[body.previousIndex].term !== body.previousTerm) {
          return send(node.id, from, 'appendReply', { term: node.term, success: false });
        }
        body.entries.forEach(function (entry, offset) {
          var position = body.previousIndex + 1 + offset;
          if (position < node.log.length && node.log[position].term !== entry.term) node.log.length = position;
          if (position >= node.log.length) node.log.push(entry);
        });
        var lastNew = body.previousIndex + body.entries.length;
        if (body.leaderCommit > node.commitIndex) node.commitIndex = Math.min(body.leaderCommit, lastNew);
        send(node.id, from, 'appendReply', { term: node.term, success: true, matchIndex: lastNew });
      },
      appendReply: function (node, from, body) {
        if (body.term > node.term) return becomeFollower(node, body.term);
        if (node.role !== 'leader' || body.term !== node.term) return;
        if (body.success) {
          node.matchIndex[from] = Math.max(node.matchIndex[from], body.matchIndex);
          node.nextIndex[from] = node.matchIndex[from] + 1;
          advanceCommit(node);
        } else {
          node.nextIndex[from] = Math.max(1, node.nextIndex[from] - 1);
        }
      }
    };

    function step(stepSize) {
      simulation.now += stepSize;
      var arrived = simulation.messages.filter(function (message) { return message.deliverAt <= simulation.now; });
      simulation.messages = simulation.messages.filter(function (message) { return message.deliverAt > simulation.now; });
      arrived.forEach(function (message) {
        var target = simulation.nodes[message.to];
        if (target.up) handlers[message.type](target, message.from, message.body);
      });
      simulation.nodes.forEach(function (node) {
        if (!node.up) return;
        if (node.role === 'leader' && simulation.now >= node.heartbeatDue) sendHeartbeats(node);
        if (node.role !== 'leader' && simulation.now >= node.electionDeadline) startPreVote(node);
      });
    }

    simulation.advance = function (duration) {
      var remaining = duration;
      while (remaining > 0) { var stepSize = Math.min(2, remaining); step(stepSize); remaining -= stepSize; }
    };
    simulation.leader = function () {
      var leaders = simulation.nodes.filter(function (node) { return node.up && node.role === 'leader'; });
      leaders.sort(function (first, second) { return second.term - first.term; });
      return leaders[0] || null;
    };
    simulation.toggle = function (id) {
      var node = simulation.nodes[id];
      if (node.up) { node.up = false; node.role = 'follower'; node.preVoteTerm = -1; return; }
      node.up = true;
      node.lastLeaderContact = -Infinity;
      resetDeadline(node);
    };
    simulation.write = function () {
      var leader = simulation.leader();
      if (!leader) return 'no-leader';
      if (leader.log.length > MAX_ENTRIES) return 'full';
      leader.log.push({ term: leader.term });
      return 'ok';
    };
    simulation.reset = function () {
      simulation.now = 0;
      simulation.messages = [];
      simulation.nodes = [];
      for (var id = 0; id < nodeCount; id++) simulation.nodes.push(freshNode(id));
    };
    simulation.majority = majority;
    simulation.reset();
    return simulation;
  }

  if (typeof module !== 'undefined' && module.exports) { module.exports = { createSimulation: createSimulation }; return; }

  var figure = document.getElementById('raft-demo');
  if (!figure) return;
  var svgNamespace = 'http://www.w3.org/2000/svg';
  var svg = figure.querySelector('svg');
  var statusLine = figure.querySelector('.demo-status');
  var simulation = createSimulation(5);
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  var SLOWDOWN = 8, RING = 108, NODE_RADIUS = 36;
  var narrow = figure.parentElement.clientWidth < 600;
  var layout = narrow
    ? { viewBox: '0 0 400 540', centerX: 200, centerY: 150, legendX: 20, legendY: 306, labelX: 20, cellX: 80, firstRowY: 330 }
    : { viewBox: '0 0 760 300', centerX: 170, centerY: 150, legendX: 390, legendY: 38, labelX: 390, cellX: 446, firstRowY: 70 };
  svg.setAttribute('viewBox', layout.viewBox);
  if (narrow) figure.classList.add('demo-narrow');
  var positions = [], nodeViews = [], logViews = [];

  function make(tag, attributes, parent) {
    var element = document.createElementNS(svgNamespace, tag);
    for (var name in attributes) element.setAttribute(name, attributes[name]);
    if (parent) parent.appendChild(element);
    return element;
  }

  for (var id = 0; id < 5; id++) {
    var angle = -Math.PI / 2 + id * 2 * Math.PI / 5;
    positions.push({ x: layout.centerX + RING * Math.cos(angle), y: layout.centerY + RING * Math.sin(angle) });
  }
  var lineLayer = make('g', {}, svg), dotLayer = make('g', {}, svg), nodeLayer = make('g', {}, svg);
  positions.forEach(function (from, fromId) {
    positions.forEach(function (to, toId) {
      if (toId > fromId) make('line', { class: 'thin', x1: from.x, y1: from.y, x2: to.x, y2: to.y }, lineLayer);
    });
  });
  make('text', { class: 'soft', x: layout.legendX, y: layout.legendY }, svg).textContent = "Each node's log: outlined when stored, filled once committed";
  positions.forEach(function (position, nodeId) {
    var group = make('g', { tabindex: 0, role: 'button', class: 'demo-node' }, nodeLayer);
    var circle = make('circle', { cx: position.x, cy: position.y, r: NODE_RADIUS }, group);
    var roleText = make('text', { x: position.x, y: position.y - 2, 'text-anchor': 'middle' }, group);
    var termText = make('text', { x: position.x, y: position.y + 15, 'text-anchor': 'middle', class: 'soft' }, group);
    nodeViews.push({ group: group, circle: circle, roleText: roleText, termText: termText });
    group.addEventListener('click', function () { simulation.toggle(nodeId); render(); });
    group.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); simulation.toggle(nodeId); render(); }
    });
    var rowY = layout.firstRowY + nodeId * 40;
    make('text', { x: layout.labelX, y: rowY + 13, class: 'soft' }, svg).textContent = 'node ' + (nodeId + 1);
    var cells = [];
    for (var slot = 0; slot < MAX_ENTRIES; slot++) cells.push(make('rect', { x: layout.cellX + slot * 24, y: rowY, width: 16, height: 16, rx: 2 }, svg));
    logViews.push(cells);
  });

  function describeNode(node) { return node.up ? node.role : 'crashed'; }

  function statusText() {
    var upCount = simulation.nodes.filter(function (node) { return node.up; }).length;
    var leader = simulation.leader();
    if (leader) return 'Node ' + (leader.id + 1) + ' is the leader in term ' + leader.term + '. Click any node to crash it.';
    if (upCount < simulation.majority) return 'No leader: only ' + upCount + ' of 5 nodes are up, and an election needs ' + simulation.majority + '. Click a crashed node to restart it.';
    return 'No leader yet: the nodes are holding an election.';
  }

  var lastStatus = '', heldMessage = '', heldUntil = 0;
  function render() {
    simulation.nodes.forEach(function (node, nodeId) {
      var view = nodeViews[nodeId], state = describeNode(node);
      view.circle.setAttribute('class', state === 'leader' ? 'leader' : state === 'candidate' ? 'demo-candidate' : state === 'crashed' ? 'demo-crashed' : 'ring');
      view.roleText.setAttribute('class', state === 'leader' ? 'leader-label' : state === 'crashed' ? 'soft' : '');
      view.termText.setAttribute('class', state === 'leader' ? 'leader-label demo-term' : 'soft');
      view.roleText.textContent = state;
      view.termText.textContent = 'term ' + node.term;
      view.group.setAttribute('aria-label', 'Node ' + (nodeId + 1) + ', ' + state + ', term ' + node.term + '. Press to ' + (node.up ? 'crash' : 'restart') + ' it.');
      logViews[nodeId].forEach(function (cell, slot) {
        var index = slot + 1;
        cell.setAttribute('class', index >= node.log.length ? 'demo-empty' : index <= node.commitIndex ? 'demo-committed' : 'demo-stored');
      });
    });
    while (dotLayer.firstChild) dotLayer.removeChild(dotLayer.firstChild);
    if (!reduceMotion.matches) {
      simulation.messages.forEach(function (message) {
        var progress = Math.min(1, (simulation.now - message.sentAt) / (message.deliverAt - message.sentAt));
        var from = positions[message.from], to = positions[message.to];
        var isAppend = message.type === 'append' || message.type === 'appendReply';
        make('circle', { cx: from.x + (to.x - from.x) * progress, cy: from.y + (to.y - from.y) * progress, r: isAppend ? 3.5 : 3,
          class: isAppend ? 'dot' : 'demo-vote-dot' }, dotLayer);
      });
    }
    var status = performance.now() < heldUntil ? heldMessage : statusText();
    if (status !== lastStatus) { statusLine.textContent = status; lastStatus = status; }
  }

  var visible = true, previousFrame = null;
  function frame(timestamp) {
    if (visible && document.visibilityState === 'visible') {
      if (previousFrame !== null) simulation.advance(Math.min(100, timestamp - previousFrame) / SLOWDOWN);
      previousFrame = timestamp;
      render();
    } else {
      previousFrame = null;
    }
    requestAnimationFrame(frame);
  }

  figure.querySelector('.demo-write').addEventListener('click', function () {
    var outcome = simulation.write();
    var upCount = simulation.nodes.filter(function (node) { return node.up; }).length;
    heldMessage = outcome === 'full' ? 'The log is full for this demo. Press Reset to start again.'
      : outcome === 'ok' ? 'The leader stored the value. It commits once a majority of nodes have it.'
      : upCount < simulation.majority ? 'No leader to take the write, so nothing was added. Restart nodes until ' + simulation.majority + ' are up.'
      : 'No leader to take the write yet: an election is under way. Try again in a moment.';
    heldUntil = performance.now() + 2500;
    render();
  });
  figure.querySelector('.demo-reset').addEventListener('click', function () { simulation.reset(); heldUntil = 0; render(); });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) { visible = entries[0].isIntersecting; }).observe(figure);
  }
  var fallback = document.getElementById('raft-static');
  if (fallback) fallback.hidden = true;
  figure.hidden = false;
  render();
  requestAnimationFrame(frame);
})();
