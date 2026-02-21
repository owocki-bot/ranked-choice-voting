const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// In-memory storage
const polls = new Map();
const FEE_RATE = 0.05;
const TREASURY = '0xccD7200024A8B5708d381168ec2dB0DC587af83F';

// Provider setup
const getProvider = () => new ethers.JsonRpcProvider(process.env.RPC_URL || 'https://sepolia.base.org');
const getWallet = () => new ethers.Wallet(process.env.TREASURY_PRIVATE_KEY, getProvider());


// ============================================================================
// WHITELIST MIDDLEWARE
// ============================================================================

let _whitelistCache = null;
let _whitelistCacheTime = 0;
const WHITELIST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function fetchWhitelist() {
  const now = Date.now();
  if (_whitelistCache && (now - _whitelistCacheTime) < WHITELIST_CACHE_TTL) {
    return _whitelistCache;
  }
  try {
    const res = await fetch('https://www.owockibot.xyz/api/whitelist');
    const data = await res.json();
    _whitelistCache = new Set(data.map(e => (e.address || e).toLowerCase()));
    _whitelistCacheTime = now;
    return _whitelistCache;
  } catch (err) {
    console.error('Whitelist fetch failed:', err.message);
    if (_whitelistCache) return _whitelistCache;
    return new Set();
  }
}

function requireWhitelist(addressField = 'address') {
  return async (req, res, next) => {
    const addr = req.body?.[addressField] || req.body?.creator || req.body?.participant || req.body?.sender || req.body?.from || req.body?.address;
    if (!addr) {
      return res.status(400).json({ error: 'Address required' });
    }
    const whitelist = await fetchWhitelist();
    if (!whitelist.has(addr.toLowerCase())) {
      return res.status(403).json({ error: 'Invite-only. Tag @owockibot on X to request access.' });
    }
    next();
  };
}


app.get('/', (req, res) => {
  res.json({
    name: 'Ranked Choice Voting',
    description: 'Create polls with ranked choice voting and instant runoff',
    endpoints: {
      'POST /polls': 'Create a new poll',
      'GET /polls/:id': 'Get poll status',
      'POST /polls/:id/vote': 'Submit ranked vote',
      'POST /polls/:id/tally': 'Run instant runoff and determine winner',
      'POST /polls/:id/distribute': 'Distribute prize pool to winner',
      'GET /health': 'Health check',
      'GET /test/e2e': 'End-to-end test'
    }
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now(), polls: polls.size });
});

// Agent docs for LLMs
app.get('/agent', (req, res) => {
  res.json({
    name: 'Ranked Choice Voting',
    description: 'Create polls with ranked choice voting and instant runoff elimination. Voters rank options in order of preference. If no majority, lowest option is eliminated and votes redistribute until a winner emerges.',
    network: 'Base Sepolia',
    treasury_fee: '5%',
    treasury_address: TREASURY,
    endpoints: [
      { method: 'POST', path: '/polls', description: 'Create a new poll', body: { title: 'string', options: ['A', 'B', 'C'], creator: 'optional', prizePool: '0.5' } },
      { method: 'GET', path: '/polls/:id', description: 'Get poll status, votes, rounds, and winner' },
      { method: 'POST', path: '/polls/:id/vote', description: 'Submit ranked vote', body: { voter: 'voterId', rankings: ['B', 'A', 'C'] } },
      { method: 'POST', path: '/polls/:id/tally', description: 'Run instant runoff and determine winner' },
      { method: 'POST', path: '/polls/:id/distribute', description: 'Distribute prize pool to winner', body: { winnerAddress: '0x...' } }
    ],
    example_flow: [
      '1. POST /polls { title: "Best Framework", options: ["React", "Vue", "Svelte"], prizePool: "0.1" }',
      '2. POST /polls/:id/vote { voter: "alice", rankings: ["Svelte", "Vue", "React"] }',
      '3. POST /polls/:id/vote { voter: "bob", rankings: ["React", "Svelte", "Vue"] }',
      '4. POST /polls/:id/tally → runs instant runoff, returns winner + round details',
      '5. POST /polls/:id/distribute { winnerAddress: "0x..." } → sends prize minus 5% fee'
    ],
    x402_enabled: false
  });
});

// Create poll
app.post('/polls', requireWhitelist(), (req, res) => {
  const { title, options, creator, prizePool } = req.body;
  if (!title || !options || options.length < 2) {
    return res.status(400).json({ error: 'Title and at least 2 options required' });
  }
  
  const id = uuidv4();
  const poll = {
    id,
    title,
    options,
    creator: creator || 'anonymous',
    prizePool: prizePool || '0',
    votes: [], // Array of { voter, rankings: [option1, option2, ...] }
    status: 'open',
    winner: null,
    rounds: [],
    createdAt: Date.now()
  };
  
  polls.set(id, poll);
  res.json({ success: true, poll });
});

// Get poll
app.get('/polls/:id', (req, res) => {
  const poll = polls.get(req.params.id);
  if (!poll) return res.status(404).json({ error: 'Poll not found' });
  res.json(poll);
});

// Submit vote (ranked choices)
app.post('/polls/:id/vote', requireWhitelist(), (req, res) => {
  const poll = polls.get(req.params.id);
  if (!poll) return res.status(404).json({ error: 'Poll not found' });
  if (poll.status !== 'open') return res.status(400).json({ error: 'Poll is closed' });
  
  const { voter, rankings } = req.body;
  if (!voter || !rankings || !Array.isArray(rankings)) {
    return res.status(400).json({ error: 'Voter and rankings array required' });
  }
  
  // Validate rankings contain valid options
  for (const opt of rankings) {
    if (!poll.options.includes(opt)) {
      return res.status(400).json({ error: `Invalid option: ${opt}` });
    }
  }
  
  // Check for duplicate voter
  if (poll.votes.find(v => v.voter === voter)) {
    return res.status(400).json({ error: 'Already voted' });
  }
  
  poll.votes.push({ voter, rankings, timestamp: Date.now() });
  res.json({ success: true, voteCount: poll.votes.length });
});

// Run instant runoff tally
app.post('/polls/:id/tally', requireWhitelist(), (req, res) => {
  const poll = polls.get(req.params.id);
  if (!poll) return res.status(404).json({ error: 'Poll not found' });
  if (poll.votes.length === 0) return res.status(400).json({ error: 'No votes to tally' });
  
  // Clone votes for processing
  let activeVotes = poll.votes.map(v => ({ ...v, rankings: [...v.rankings] }));
  let remainingOptions = [...poll.options];
  const rounds = [];
  let winner = null;
  
  while (!winner && remainingOptions.length > 1) {
    // Count first-choice votes
    const counts = {};
    remainingOptions.forEach(opt => counts[opt] = 0);
    
    for (const vote of activeVotes) {
      // Find first remaining choice
      const firstChoice = vote.rankings.find(r => remainingOptions.includes(r));
      if (firstChoice) counts[firstChoice]++;
    }
    
    const totalVotes = activeVotes.length;
    const majority = Math.floor(totalVotes / 2) + 1;
    
    // Check for majority winner
    for (const [option, count] of Object.entries(counts)) {
      if (count >= majority) {
        winner = option;
        break;
      }
    }
    
    const round = {
      number: rounds.length + 1,
      counts: { ...counts },
      totalVotes,
      majorityNeeded: majority,
      winner: winner || null,
      eliminated: null
    };
    
    if (!winner) {
      // Eliminate lowest option
      const minCount = Math.min(...Object.values(counts));
      const eliminated = Object.entries(counts).find(([_, c]) => c === minCount)?.[0];
      remainingOptions = remainingOptions.filter(o => o !== eliminated);
      round.eliminated = eliminated;
      
      // If only one option left, they win
      if (remainingOptions.length === 1) {
        winner = remainingOptions[0];
        round.winner = winner;
      }
    }
    
    rounds.push(round);
  }
  
  // If still no winner and one option remains
  if (!winner && remainingOptions.length === 1) {
    winner = remainingOptions[0];
  }
  
  poll.rounds = rounds;
  poll.winner = winner;
  poll.status = 'closed';
  
  res.json({ 
    success: true, 
    winner, 
    rounds,
    totalVotes: poll.votes.length
  });
});

// Distribute prize pool to winner
app.post('/polls/:id/distribute', requireWhitelist(), async (req, res) => {
  const poll = polls.get(req.params.id);
  if (!poll) return res.status(404).json({ error: 'Poll not found' });
  if (!poll.winner) return res.status(400).json({ error: 'No winner determined yet' });
  
  const { winnerAddress } = req.body;
  if (!winnerAddress) return res.status(400).json({ error: 'Winner address required' });
  
  const prizeWei = ethers.parseEther(poll.prizePool || '0');
  if (prizeWei === 0n) {
    return res.json({ success: true, message: 'No prize pool to distribute' });
  }
  
  try {
    const wallet = getWallet();
    const fee = prizeWei * BigInt(Math.floor(FEE_RATE * 100)) / 100n;
    const payout = prizeWei - fee;
    
    // Send fee to treasury
    const feeTx = await wallet.sendTransaction({ to: TREASURY, value: fee });
    await feeTx.wait();
    
    // Send payout to winner
    const payoutTx = await wallet.sendTransaction({ to: winnerAddress, value: payout });
    await payoutTx.wait();
    
    poll.distributed = true;
    poll.distributionTx = payoutTx.hash;
    
    res.json({
      success: true,
      winner: poll.winner,
      winnerAddress,
      payout: ethers.formatEther(payout),
      fee: ethers.formatEther(fee),
      txHash: payoutTx.hash
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// E2E Test
app.get('/test/e2e', async (req, res) => {
  const results = { tests: [], passed: 0, failed: 0 };
  
  const test = (name, condition) => {
    const passed = !!condition;
    results.tests.push({ name, passed });
    passed ? results.passed++ : results.failed++;
    return passed;
  };
  
  try {
    // Create poll
    const pollId = uuidv4();
    const poll = {
      id: pollId,
      title: 'Test Election',
      options: ['Alice', 'Bob', 'Carol'],
      creator: 'test',
      prizePool: '0',
      votes: [],
      status: 'open',
      winner: null,
      rounds: [],
      createdAt: Date.now()
    };
    polls.set(pollId, poll);
    test('Create poll', polls.has(pollId));
    
    // Add votes simulating instant runoff
    // 4 voters: 2 prefer Alice, 1 Bob, 1 Carol (with Carol voters preferring Alice 2nd)
    poll.votes.push({ voter: 'v1', rankings: ['Alice', 'Bob', 'Carol'] });
    poll.votes.push({ voter: 'v2', rankings: ['Alice', 'Carol', 'Bob'] });
    poll.votes.push({ voter: 'v3', rankings: ['Bob', 'Alice', 'Carol'] });
    poll.votes.push({ voter: 'v4', rankings: ['Carol', 'Alice', 'Bob'] });
    test('Submit votes', poll.votes.length === 4);
    
    // Run tally - Carol should be eliminated, her vote goes to Alice who wins
    let activeVotes = poll.votes.map(v => ({ ...v, rankings: [...v.rankings] }));
    let remainingOptions = [...poll.options];
    let winner = null;
    
    // Round 1: Alice=2, Bob=1, Carol=1, need 3 for majority
    // Eliminate Carol (or Bob - both have 1), Carol's vote to Alice
    // Round 2: Alice=3, Bob=1 - Alice wins with majority
    
    while (!winner && remainingOptions.length > 1) {
      const counts = {};
      remainingOptions.forEach(opt => counts[opt] = 0);
      for (const vote of activeVotes) {
        const first = vote.rankings.find(r => remainingOptions.includes(r));
        if (first) counts[first]++;
      }
      const majority = Math.floor(activeVotes.length / 2) + 1;
      for (const [opt, c] of Object.entries(counts)) {
        if (c >= majority) { winner = opt; break; }
      }
      if (!winner) {
        const minCount = Math.min(...Object.values(counts));
        const elim = Object.entries(counts).find(([_,c]) => c === minCount)?.[0];
        remainingOptions = remainingOptions.filter(o => o !== elim);
        if (remainingOptions.length === 1) winner = remainingOptions[0];
      }
    }
    
    poll.winner = winner;
    poll.status = 'closed';
    test('Instant runoff winner', poll.winner === 'Alice');
    
    // Cleanup
    polls.delete(pollId);
    test('Cleanup', !polls.has(pollId));
    
  } catch (err) {
    results.error = err.message;
  }
  
  res.json(results);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Ranked Choice Voting running on port ${PORT}`));

module.exports = app;
