import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSchema } from './helpers/test-server.mjs';
import { createPerformanceStore, migrateRepository, performanceHistory, summarizePerformances } from '../lib/repository.mjs';

async function fixture() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  await createSchema(db);
  // 独立构造旧版全局名称约束，避免未来初始化定义改变后丢失迁移覆盖。
  db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE shops; CREATE TABLE shops (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  db.pragma('foreign_keys = ON');
  db.prepare("INSERT INTO users(username,password_hash) VALUES('test_one','测试占位'),('test_two','测试占位')").run();
  db.prepare("INSERT INTO shops(name,user_id) VALUES('旧版门店',1)").run();
  db.prepare("INSERT INTO platforms(shop_id,type,name,merchant_shop_id) VALUES(1,'taobao_flash','测试平台','pending-test')").run();
  return db;
}

const performance = (date, values = {}) => ({ businessDate: date, settleAmount: '100.00', orderTransAmount: '100.00', otherTransAmount: '0.00', recordCount: 10, expectedIncome: '100.00', pendingIncome: '80.00', averageOrderValue: 10, payload: { metricSource: '测试经营快照' }, ...values });

test('存量门店迁移保留子表归属并按用户约束名称', async () => {
  const db = await fixture();
  try {
    db.prepare(`INSERT INTO performances(platform_id,business_date,settle_amount,order_trans_amount,other_trans_amount,record_count,payload_json,queried_at)
      VALUES(1,'2026-01-01','1','1','0',1,'{"metricSource":"旧版数据"}',CURRENT_TIMESTAMP)`).run();
    db.prepare("INSERT INTO auth_sessions(platform_id,storage_state) VALUES(1,'测试占位授权')").run();
    migrateRepository(db);
    db.prepare('INSERT INTO shops(name,user_id) VALUES (?,?)').run('旧版门店',2);
    assert.throws(() => db.prepare('INSERT INTO shops(name,user_id) VALUES (?,?)').run('旧版门店',1));
    assert.equal(db.prepare('SELECT shop_id FROM platforms WHERE id=1').get().shop_id,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM performances').get().total,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM auth_sessions').get().total,1);
    assert.deepEqual(db.pragma('foreign_key_check'),[]);
    assert.equal(db.prepare('SELECT metric_source FROM performances').get().metric_source,'旧版数据');
    migrateRepository(db);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM shops').get().total,2);
  } finally { db.close(); }
});

test('历史同步的未提供指标保留已有快照，明确零与null分别处理', async () => {
  const db=await fixture();
  try {
    migrateRepository(db);
    const store=createPerformanceStore(db);
    store.save(1,performance('2026-01-01'));
    store.save(1,performance('2026-01-01',{recordCount:undefined,expectedIncome:undefined,averageOrderValue:undefined,pendingIncome:'90.00'}));
    const kept=store.get(1,'2026-01-01');
    assert.equal(kept.expected_income,'100.00');
    assert.equal(kept.record_count,10);
    assert.equal(kept.order_count_available,1);
    assert.equal(kept.average_order_value,'10.00');
    assert.equal(kept.pending_income,'90.00');
    store.save(1,performance('2026-01-01',{recordCount:0,expectedIncome:0,averageOrderValue:0,pendingIncome:0}));
    const zero=store.get(1,'2026-01-01');
    assert.equal(zero.expected_income,'0.00');
    assert.equal(zero.record_count,0);
    assert.equal(zero.order_count_available,1);
    store.save(1,performance('2026-01-01',{recordCount:null,expectedIncome:null,averageOrderValue:null}));
    const cleared=store.get(1,'2026-01-01');
    assert.equal(cleared.expected_income,null);
    assert.equal(cleared.order_count_available,0);
    assert.equal(cleared.average_order_value,null);
  } finally { db.close(); }
});

test('非法日期与订单值不产生错误写入',async()=>{
  const db=await fixture();
  try{
    migrateRepository(db);const store=createPerformanceStore(db);
    for(const item of [performance('2026-02-30'),performance('2026-01-01',{recordCount:-1}),performance('2026-01-01',{recordCount:1.5}),performance('2026-01-01',{expectedIncome:Infinity})]) assert.throws(()=>store.save(1,item));
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM performances').get().total,0);
  }finally{db.close();}
});

test('历史全区间汇总独立于分页，日期查询使用索引',async()=>{
  const db=await fixture();
  try{
    migrateRepository(db);const store=createPerformanceStore(db);
    for(let index=0;index<120;index++)store.save(1,performance(new Date(Date.UTC(2026,0,1+index)).toISOString().slice(0,10)));
    const first=performanceHistory(db,1,{startDate:'2026-01-01',endDate:'2026-04-30',page:1,pageSize:25});
    const last=performanceHistory(db,1,{startDate:'2026-01-01',endDate:'2026-04-30',page:5,pageSize:25});
    assert.equal(first.total,120);assert.equal(first.records.length,25);assert.equal(first.hasMore,true);
    assert.equal(last.records.length,20);assert.equal(last.hasMore,false);assert.equal(first.summary.expectedTotal,'12000.00');
    assert.deepEqual(first.summary,last.summary);
    assert.equal(first.records[0].payload_json,undefined);
    const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT performances.* FROM performances JOIN platforms ON platforms.id=performances.platform_id
      JOIN shops ON shops.id=platforms.shop_id WHERE shops.user_id=? AND performances.business_date=?`).all(1,'2026-01-01');
    assert.ok(plan.some((row)=>/SEARCH performances.*business_date/.test(row.detail)),JSON.stringify(plan));
  }finally{db.close();}
});

test('综合客单价使用同一可用收入订单集合，缺失值不同于零',()=>{
  const summary=summarizePerformances([{expected_income:'100.00',record_count:10,order_count_available:1},{expected_income:null,record_count:10,order_count_available:1}]);
  assert.equal(summary.averageOrderValue,'10.00');assert.equal(summary.expectedTotal,'100.00');assert.equal(summary.orderTotal,20);
  const missing=summarizePerformances([{expected_income:null,record_count:0,order_count_available:0}]);
  assert.equal(missing.expectedTotal,null);assert.equal(missing.orderTotal,null);
  const zero=summarizePerformances([{expected_income:'0.00',record_count:0,order_count_available:1}]);
  assert.equal(zero.expectedTotal,'0.00');assert.equal(zero.orderTotal,0);
});
