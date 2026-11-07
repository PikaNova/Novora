import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_INITIALIZATION, normalizeInitialization, resolveSchoolLogo } from '../src/utils/settings/school.js';
import {
  applySiteDraft,
  isHttpUrl,
  isLogoSource,
  publicSecurityUrl,
  siteDraftFrom,
  validateSiteDraft,
} from '../src/utils/settings/site.js';

test('initialization preserves optional filing and logo variants while legacy settings use defaults', () => {
  const legacy = normalizeInitialization({ schoolLogo: 'legacy-logo' });
  assert.equal(resolveSchoolLogo(legacy, 'dark'), 'legacy-logo');
  assert.equal(resolveSchoolLogo(legacy, 'light'), 'legacy-logo');
  assert.equal(resolveSchoolLogo(legacy, 'print'), 'legacy-logo');

  const updated = normalizeInitialization({
    ...DEFAULT_INITIALIZATION,
    schoolLogo: 'base-logo',
    schoolLogoOnDark: 'dark-logo',
    filing: { icp: ' ICP-123 ', publicSecurity: '11010102000001', showIcon: true },
  });
  assert.equal(resolveSchoolLogo(updated, 'dark'), 'dark-logo');
  assert.equal(resolveSchoolLogo(updated, 'light'), 'base-logo');
  assert.deepEqual(updated.filing, { icp: 'ICP-123', publicSecurity: '11010102000001', showIcon: true });
});

test('site draft validates safe image sources and filing numbers, then applies normalized values', () => {
  assert.equal(isHttpUrl('https://example.edu.cn/logo.png'), true);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isLogoSource('data:image/webp;base64,AAAA'), true);
  assert.equal(isLogoSource('data:text/html;base64,AAAA'), false);
  assert.equal(
    publicSecurityUrl('京公网安备 11010102000001 号'),
    'https://beian.mps.gov.cn/#/query/webSearch?code=11010102000001',
  );

  const draft = siteDraftFrom(normalizeInitialization({ province: '广东省', schoolName: '一中' }));
  draft.filing.publicSecurity = '编号123';
  assert.equal(validateSiteDraft(draft).publicSecurity, '请填写含 14 位备案编号的公安备案号');
  draft.filing.publicSecurity = '京公网安备 11010102000001 号';
  draft.seo.siteUrl = 'https://example.edu.cn/';
  const applied = applySiteDraft(normalizeInitialization(undefined), draft);
  draft.seo.siteTitle = '示例学校考试看板';
  const titled = applySiteDraft(normalizeInitialization(undefined), draft);
  assert.equal(titled.seo.siteTitle, '示例学校考试看板');
  assert.equal(applied.schoolFullName, '广东省一中');
  assert.equal(applied.seo.siteUrl, 'https://example.edu.cn');
  assert.equal(applied.filing?.publicSecurity, '京公网安备 11010102000001 号');
});
