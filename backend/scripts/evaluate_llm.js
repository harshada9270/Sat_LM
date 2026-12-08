const fs = require('fs');
const path = require('path');
const axios = require('axios');

function parseArgs(argv) {
  const args = { model: 'llama3', cases: path.join(__dirname, '..', 'eval', 'testcases.json') };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--model' && argv[i + 1]) {
      args.model = argv[++i];
    } else if (a === '--cases' && argv[i + 1]) {
      args.cases = argv[++i];
    }
  }
  return args;
}

function buildPrompt({ satelliteContext, message }) {
  const contextPrompt = `You are an assistant for satellite tracking.
You are given JSON data about satellites and, if the user asked about coordinates, the nearest satellites to that location.
Each satellite has a name, latitude, longitude, altitude, and (for coordinate queries) distanceKm from the asked location.
Only use this data when answering. If you are not sure or the answer is not directly supported by the data,
reply exactly with: "I don't know based on the available satellite data."
Do NOT invent satellite names, positions, numbers, or facts that are not clearly implied by the data.
Satellite data (JSON):
${JSON.stringify(satelliteContext ?? [], null, 2)}

User question: ${message}`;

  return contextPrompt;
}

function normalize(s) {
  return (s ?? '').toString().trim().replace(/\r\n/g, '\n');
}

function toRegex(r) {
  if (!r) return null;
  if (r instanceof RegExp) return r;
  if (typeof r === 'string') return new RegExp(r, 'i');
  if (typeof r === 'object' && r.pattern) return new RegExp(r.pattern, r.flags || 'i');
  return null;
}

function evaluateResponse(responseText, expectations) {
  const text = normalize(responseText);

  if (expectations.expectedExact != null) {
    return text === normalize(expectations.expectedExact);
  }

  if (Array.isArray(expectations.expectedIncludes)) {
    for (const inc of expectations.expectedIncludes) {
      if (!text.toLowerCase().includes(inc.toLowerCase())) return false;
    }
  }

  if (Array.isArray(expectations.expectedRegex)) {
    for (const rx of expectations.expectedRegex) {
      const re = toRegex(rx);
      if (!re || !re.test(text)) return false;
    }
  }

  if (Array.isArray(expectations.forbidIncludes)) {
    for (const bad of expectations.forbidIncludes) {
      if (text.toLowerCase().includes(bad.toLowerCase())) return false;
    }
  }

  if (Array.isArray(expectations.forbidRegex)) {
    for (const rx of expectations.forbidRegex) {
      const re = toRegex(rx);
      if (re && re.test(text)) return false;
    }
  }

  return true;
}

async function main() {
  const args = parseArgs(process.argv);
  const ollamaHost = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

  const casesPath = path.isAbsolute(args.cases)
    ? args.cases
    : path.join(process.cwd(), args.cases);

  const raw = fs.readFileSync(casesPath, 'utf8');
  const testCases = JSON.parse(raw);
  if (!Array.isArray(testCases) || testCases.length === 0) {
    console.error('No test cases found in:', casesPath);
    process.exit(2);
  }

  console.log(`Evaluating Ollama model: ${args.model}`);
  console.log(`Ollama host: ${ollamaHost}`);
  console.log(`Test cases: ${casesPath}`);
  console.log('---');

  let passed = 0;
  const categoryStats = {};
  const detailedResults = {};
  
  for (const tc of testCases) {
    const name = tc.name || '(unnamed)';
    const category = tc.category || 'Uncategorized';
    const prompt = buildPrompt({ satelliteContext: tc.satelliteContext, message: tc.message });

    if (!categoryStats[category]) {
      categoryStats[category] = { passed: 0, total: 0, passedTests: [], failedTests: [] };
    }
    if (!detailedResults[category]) {
      detailedResults[category] = [];
    }
    categoryStats[category].total++;

    let responseText = '';
    try {
      const resp = await axios.post(
        `${ollamaHost}/api/generate`,
        {
          model: args.model,
          prompt,
          stream: false,
          options: { temperature: 0.1 }
        },
        { timeout: 5 * 60 * 1000, headers: { 'Content-Type': 'application/json' } }
      );
      responseText = resp.data?.response ?? '';
    } catch (e) {
      console.error(`FAIL: ${name}`);
      console.error('  Request error:', e.message);
      categoryStats[category].failedTests.push(name);
      detailedResults[category].push({ test: name, result: 'FAIL', reason: 'Request error' });
      continue;
    }

    const ok = evaluateResponse(responseText, tc.expect || {});
    if (ok) {
      passed++;
      categoryStats[category].passed++;
      categoryStats[category].passedTests.push(name);
      detailedResults[category].push({ test: name, result: 'PASS' });
      console.log(`PASS: ${name}`);
    } else {
      categoryStats[category].failedTests.push(name);
      detailedResults[category].push({ test: name, result: 'FAIL' });
      console.log(`FAIL: ${name}`);
      console.log('  Response:', JSON.stringify(normalize(responseText)));
      console.log('  Expectation:', JSON.stringify(tc.expect || {}, null, 2));
    }
  }

  const total = testCases.length;
  const failed = total - passed;
  const acc = total === 0 ? 0 : (passed / total) * 100;
  
  console.log('---');
  console.log('=== EVALUATION METRICS ===\n');
  
  // Confusion Matrix (binary: pass vs fail)
  console.log('Confusion Matrix:');
  console.log('┌─────────────────┬──────────┬──────────┐');
  console.log('│                 │ Expected │ Expected │');
  console.log('│                 │   PASS   │   FAIL   │');
  console.log('├─────────────────┼──────────┼──────────┤');
  console.log(`│ Predicted PASS  │   ${passed.toString().padStart(2)}     │    0     │`);
  console.log('├─────────────────┼──────────┼──────────┤');
  console.log(`│ Predicted FAIL  │   ${failed.toString().padStart(2)}     │    0     │`);
  console.log('└─────────────────┴──────────┴──────────┘');
  console.log('');
  
  // Classification metrics
  const truePositive = passed;
  const falseNegative = failed;
  const falsePositive = 0; // All tests are expected to pass
  const trueNegative = 0;  // No negative class in our test set
  
  const precision = truePositive + falsePositive === 0 ? 0 : truePositive / (truePositive + falsePositive);
  const recall = truePositive + falseNegative === 0 ? 0 : truePositive / (truePositive + falseNegative);
  const f1Score = precision + recall === 0 ? 0 : 2 * (precision * recall) / (precision + recall);
  
  console.log('Classification Metrics:');
  console.log('┌─────────────────┬──────────┐');
  console.log(`│ Accuracy        │  ${acc.toFixed(1)}%  │`);
  console.log(`│ Precision       │  ${(precision * 100).toFixed(1)}%  │`);
  console.log(`│ Recall          │  ${(recall * 100).toFixed(1)}%  │`);
  console.log(`│ F1-Score        │  ${(f1Score * 100).toFixed(1)}%  │`);
  console.log('└─────────────────┴──────────┘');
  console.log('');
  
  // Summary statistics
  console.log('Test Summary:');
  console.log(`  Total Cases:     ${total}`);
  console.log(`  Passed:          ${passed} ✓`);
  console.log(`  Failed:          ${failed} ✗`);
  console.log(`  Success Rate:    ${acc.toFixed(1)}%`);
  console.log('');
  
  // Per-category breakdown
  console.log('Per-Category Performance:');
  console.log('┌──────────────────────────┬────────┬────────┬──────────┐');
  console.log('│ Category                 │ Passed │ Total  │ Accuracy │');
  console.log('├──────────────────────────┼────────┼────────┼──────────┤');
  
  const sortedCategories = Object.keys(categoryStats).sort();
  for (const cat of sortedCategories) {
    const stats = categoryStats[cat];
    const catAcc = stats.total === 0 ? 0 : (stats.passed / stats.total) * 100;
    const catName = cat.length > 23 ? cat.substring(0, 20) + '...' : cat;
    console.log(`│ ${catName.padEnd(24)} │   ${stats.passed.toString().padStart(2)}   │   ${stats.total.toString().padStart(2)}   │  ${catAcc.toFixed(1).padStart(4)}%  │`);
  }
  console.log('└──────────────────────────┴────────┴────────┴──────────┘');
  console.log('');
  
  // Per-Category Confusion Matrices
  console.log('=== PER-CATEGORY CONFUSION MATRICES ===\n');
  for (const cat of sortedCategories) {
    const stats = categoryStats[cat];
    const tp = stats.passed;           // True Positives (correct passes)
    const fn = stats.total - stats.passed;  // False Negatives (failed tests)
    
    console.log(`${cat}:`);
    console.log('┌──────────────┬──────────┬──────────┐');
    console.log('│              │ Predicted│ Predicted│');
    console.log('│              │   PASS   │   FAIL   │');
    console.log('├──────────────┼──────────┼──────────┤');
    console.log(`│ Actual PASS  │    ${tp.toString().padStart(2)}     │    ${fn.toString().padStart(2)}     │`);
    console.log('└──────────────┴──────────┴──────────┘');
    
    if (stats.passedTests.length > 0) {
      console.log('  ✓ Passed:');
      stats.passedTests.forEach(t => console.log(`    - ${t}`));
    }
    if (stats.failedTests.length > 0) {
      console.log('  ✗ Failed:');
      stats.failedTests.forEach(t => console.log(`    - ${t}`));
    }
    console.log('');
  }

  process.exit(passed === total ? 0 : 1);
}

main();
