const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');

let ws;
try {
  ws = require('ws');
} catch (e) {}

// 등록된 Supabase 프로젝트 목록 구성
const targets = [
  {
    name: '시모니 1.0 (Simony)',
    url: process.env.SIMONY_URL,
    key: process.env.SIMONY_KEY,
    healthUrl: process.env.SIMONY_HEALTH_URL,
    tables: ['regions', 'forms', 'survey_questions']
  },
  {
    name: '심케어 (Simcare)',
    url: process.env.SIMCARE_URL,
    key: process.env.SIMCARE_KEY,
    healthUrl: process.env.SIMCARE_HEALTH_URL,
    tables: ['tenants', 'regions', 'forms']
  }
];

// 레거시 SUPABASE_URL이 별도로 있을 경우 추가 (단, 이미 등록된 URL과 다를 때만)
if (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
  const isDuplicate = targets.some(t => t.url && t.url.trim() === process.env.SUPABASE_URL.trim());
  if (!isDuplicate) {
    targets.push({
      name: '기본 등록 프로젝트 (Legacy)',
      url: process.env.SUPABASE_URL,
      key: process.env.SUPABASE_ANON_KEY,
      tables: ['clients']
    });
  }
}

async function withRetry(fn, retries = 2, delayMs = 2000) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

async function checkWorkerHealth(healthUrl) {
  return withRetry(async () => {
    const res = await fetch(healthUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await res.json().catch(() => null);
    if (!body || body.ok !== true) {
      throw new Error(`unhealthy response (ok=${body ? body.ok : 'invalid'})`);
    }
    return body;
  });
}

async function pingProject(target) {
  if (!target.url || !target.key) {
    console.warn(`⚠️ [${target.name}] URL 또는 KEY가 설정되지 않아 건너뜁니다.`);
    return { name: target.name, success: false, message: 'Missing credentials' };
  }

  console.log(`\n======================================================`);
  console.log(`🚀 [${target.name}] 핑(Keep-Alive) 점검 시작...`);
  console.log(`🌐 엔드포인트: ${target.url}`);

  try {
    const clientOptions = {
      auth: { persistSession: false }
    };
    if (ws) {
      clientOptions.realtime = { transport: ws };
    }

    const supabase = createClient(target.url, target.key, clientOptions);

    let restSuccess = false;
    let details = [];

    for (const table of target.tables) {
      try {
        const { data, error, status } = await withRetry(async () => {
          const r = await supabase
            .from(table)
            .select('id')
            .limit(1);
          if (r.error && (!r.status || r.status >= 500)) {
            throw new Error(r.error.message || `status ${r.status}`);
          }
          return r;
        });

        if (error) {
          console.warn(`  - [테이블 ${table}] 응답 에러 (status: ${status}): ${error.message}`);
          details.push(`${table}: error (${error.message})`);
        } else {
          const rowCount = data ? data.length : 0;
          console.log(`  - [테이블 ${table}] 조회 성공! 반환 행 수: ${rowCount}`);
          details.push(`${table}: OK (${rowCount} rows)`);
          restSuccess = true;
        }
      } catch (tableErr) {
        console.warn(`  - [테이블 ${table}] 예외 발생: ${tableErr.message}`);
        details.push(`${table}: exception (${tableErr.message})`);
      }
    }

    let healthSuccess = true;
    if (target.healthUrl) {
      try {
        const health = await checkWorkerHealth(target.healthUrl);
        console.log(`  - [Worker /api/health] 점검 성공! (service: ${health.service || 'worker'}, ok: ${health.ok})`);
        details.push(`worker-health: OK`);
      } catch (healthErr) {
        console.warn(`  - [Worker /api/health] 점검 실패: ${healthErr.message}`);
        details.push(`worker-health: error (${healthErr.message})`);
        healthSuccess = false;
      }
    }

    const overallSuccess = restSuccess && healthSuccess;

    if (overallSuccess) {
      console.log(`✅ [${target.name}] 핑 성공! 활성 상태 유지 완료.`);
      return { name: target.name, success: true, details: details.join(', ') };
    } else {
      console.error(`❌ [${target.name}] 핑 점검 실패.`);
      return { name: target.name, success: false, details: details.join(', ') };
    }
  } catch (err) {
    console.error(`❌ [${target.name}] 클라이언트 연결 실패:`, err.message);
    return { name: target.name, success: false, message: err.message };
  }
}

async function run() {
  console.log(`⚡ Supabase Multi-Project Keep-Alive 실행 시작 (${new Date().toISOString()})`);
  const results = [];

  for (const target of targets) {
    const res = await pingProject(target);
    results.push(res);
  }

  console.log(`\n======================================================`);
  console.log(`📊 최종 핑 결과 요약:`);
  let hasFailure = false;
  for (const r of results) {
    const mark = r.success ? '✅' : '❌';
    console.log(`${mark} ${r.name}: ${r.success ? '성공' : '실패'} (${r.details || r.message})`);
    if (!r.success && r.message !== 'Missing credentials') {
      hasFailure = true;
    }
  }

  // STATUS.md 생성 (최근 실행 기록 및 60일 깃허브 액션 중단 방지용)
  const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
  let statusMd = `# Supabase Multi-Ping Status\n\n`;
  statusMd += `> 자동 핑 시스템이 정상 작동 중입니다. (매일 2회 정기 점검)\n\n`;
  statusMd += `**마지막 점검 시각:** \`${nowStr}\`\n\n`;
  statusMd += `| 프로젝트명 | 상태 | 세부 정보 |\n`;
  statusMd += `| :--- | :---: | :--- |\n`;
  for (const r of results) {
    const mark = r.success ? '🟢 정상 (Active)' : '🔴 확인 필요';
    statusMd += `| **${r.name}** | ${mark} | ${r.details || r.message} |\n`;
  }
  statusMd += `\n*본 파일은 GitHub Actions의 60일 미활동 자동 비활성화를 방지하기 위해 정기 업데이트됩니다.*\n`;

  fs.writeFileSync('STATUS.md', statusMd, 'utf8');
  console.log(`📝 STATUS.md 갱신 완료.`);

  if (hasFailure) {
    console.error(`\n❌ 하나 이상의 활성 프로젝트 핑에 실패했습니다.`);
    process.exit(1);
  } else {
    console.log(`\n🎉 모든 활성 프로젝트의 핑이 성공적으로 완료되었습니다.`);
  }
}

run();
