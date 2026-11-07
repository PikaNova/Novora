import { schoolFullName } from '../../data/provinces.js';
import { normalizeSiteFiling, type InitializationState, type SeoSettings, type SiteFiling } from './school.js';

export type SiteDraft = {
  province: string;
  schoolName: string;
  schoolLogo: string;
  schoolLogoOnDark: string;
  schoolLogoOnLight: string;
  schoolPrintLogo: string;
  seo: SeoSettings;
  filing: SiteFiling;
};

export function siteDraftFrom(init: InitializationState): SiteDraft {
  return {
    province: init.province,
    schoolName: init.schoolName,
    schoolLogo: init.schoolLogo ?? '',
    schoolLogoOnDark: init.schoolLogoOnDark ?? '',
    schoolLogoOnLight: init.schoolLogoOnLight ?? '',
    schoolPrintLogo: init.schoolPrintLogo ?? '',
    seo: { ...init.seo },
    filing: normalizeSiteFiling(init.filing),
  };
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isLogoSource(value: string): boolean {
  return !value || isHttpUrl(value) || /^data:image\/(png|jpeg|webp);base64,[a-z\d+/=]+$/i.test(value);
}

export function validateSiteDraft(draft: SiteDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.province) errors.province = '请选择省份或地区';
  if (!draft.schoolName.trim()) errors.schoolName = '请填写学校名称';
  else if (draft.schoolName.trim().length > 80) errors.schoolName = '学校名称不能超过 80 字';
  if (draft.seo.siteUrl.trim() && !isHttpUrl(draft.seo.siteUrl.trim()))
    errors.siteUrl = '请输入完整的 http:// 或 https:// 地址';
  for (const key of ['schoolLogo', 'schoolLogoOnDark', 'schoolLogoOnLight', 'schoolPrintLogo'] as const) {
    if (!isLogoSource(draft[key].trim())) errors[key] = '请上传 PNG / JPEG / WebP 图片，或填写完整的 http(s) 图片地址';
  }
  if (draft.filing.publicSecurity && !/\d{14}/.test(draft.filing.publicSecurity.trim())) {
    errors.publicSecurity = '请填写含 14 位备案编号的公安备案号';
  }
  return errors;
}

export function applySiteDraft(init: InitializationState, draft: SiteDraft): InitializationState {
  return {
    ...init,
    ...draft,
    schoolName: draft.schoolName.trim(),
    schoolFullName: schoolFullName(draft.province, draft.schoolName.trim()),
    schoolLogo: draft.schoolLogo.trim(),
    schoolLogoOnDark: draft.schoolLogoOnDark.trim(),
    schoolLogoOnLight: draft.schoolLogoOnLight.trim(),
    schoolPrintLogo: draft.schoolPrintLogo.trim(),
    seo: {
      siteTitle: draft.seo.siteTitle.trim(),
      titleSuffix: draft.seo.titleSuffix.trim(),
      description: draft.seo.description.trim(),
      keywords: draft.seo.keywords.trim(),
      siteUrl: draft.seo.siteUrl.trim().replace(/\/+$/, ''),
    },
    filing: normalizeSiteFiling(draft.filing),
    wizardVersion: Math.max(2, init.wizardVersion),
  };
}

export function publicSecurityUrl(value: string): string | undefined {
  const number = value.match(/\d{14}/)?.[0];
  return number ? `https://beian.mps.gov.cn/#/query/webSearch?code=${number}` : undefined;
}
