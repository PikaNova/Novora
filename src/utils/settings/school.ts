/** Grade, class, and initialization-wizard settings. */

import type { SchoolClass, SchoolGrade } from '../../types/school.js';
import { normalizeSubjectList } from '../../data/subjects.js';

export interface SeoSettings {
  siteTitle: string;
  titleSuffix: string;
  description: string;
  keywords: string;
  siteUrl: string;
}

export const DEFAULT_SEO_SETTINGS: SeoSettings = {
  siteTitle: '',
  titleSuffix: '',
  description: '',
  keywords: '',
  siteUrl: '',
};

export function normalizeSeoSettings(raw: unknown): SeoSettings {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<SeoSettings>;
  return {
    siteTitle: String(src.siteTitle ?? '').trim(),
    titleSuffix: String(src.titleSuffix ?? '').trim(),
    description: String(src.description ?? '').trim(),
    keywords: String(src.keywords ?? '').trim(),
    siteUrl: String(src.siteUrl ?? '')
      .trim()
      .replace(/\/+$/, ''),
  };
}

export interface InitializationState {
  completedAt: number;
  wizardVersion: number;
  demoDataImported: boolean;
  province: string;
  schoolName: string;
  schoolFullName: string;
  schoolLogo?: string;
  /** Optional variants; absent values use schoolLogo. */
  schoolLogoOnDark?: string;
  schoolLogoOnLight?: string;
  schoolPrintLogo?: string;
  filing?: SiteFiling;
  subjectTrackModeEnabled: boolean;
  seo: SeoSettings;
}

export interface SiteFiling {
  icp: string;
  publicSecurity: string;
  showIcon: boolean;
}

export function normalizeSiteFiling(raw: unknown): SiteFiling {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<SiteFiling>;
  return {
    icp: typeof src.icp === 'string' ? src.icp.trim() : '',
    publicSecurity: typeof src.publicSecurity === 'string' ? src.publicSecurity.trim() : '',
    showIcon: src.showIcon === true,
  };
}

export function resolveSchoolLogo(init: InitializationState, background: 'dark' | 'light' | 'print'): string {
  const variant =
    background === 'print'
      ? init.schoolPrintLogo
      : background === 'dark'
        ? init.schoolLogoOnDark
        : init.schoolLogoOnLight;
  return variant || init.schoolLogo || '';
}

export const DEFAULT_INITIALIZATION: InitializationState = {
  completedAt: 0,
  wizardVersion: 2,
  demoDataImported: false,
  province: '',
  schoolName: '',
  schoolFullName: '',
  schoolLogo: '',
  subjectTrackModeEnabled: false,
  seo: DEFAULT_SEO_SETTINGS,
};

export function normalizeGrades(raw: unknown): SchoolGrade[] {
  const list = (Array.isArray(raw) ? raw : []) as Array<Partial<SchoolGrade>>;
  return list.filter(Boolean).map((grade, index) => ({
    id: String(grade.id),
    name: String(grade.name),
    order: Number.isFinite(grade.order) ? (grade.order as number) : index,
    enabled: grade.enabled !== false,
  }));
}

export function normalizeClasses(raw: unknown, grades: SchoolGrade[]): SchoolClass[] {
  const list = (Array.isArray(raw) ? raw : []) as Array<Partial<SchoolClass>>;
  return list
    .filter(Boolean)
    .map((item, index) => ({
      id: String(item.id),
      gradeId: String(item.gradeId),
      name: String(item.name),
      order: Number.isFinite(item.order) ? (item.order as number) : index,
      enabled: item.enabled !== false,
      track: Array.isArray(item.track) ? normalizeSubjectList(item.track.map(String)) : undefined,
    }))
    .filter((item) => grades.some((grade) => grade.id === item.gradeId));
}

export function normalizeSelectedGradeId(raw: unknown, grades: SchoolGrade[]): string {
  return grades.some((grade) => grade.id === raw) ? String(raw) : '';
}

export function normalizeSelectedClassId(raw: unknown, classes: SchoolClass[], selectedGradeId: string): string {
  return classes.some((item) => item.id === raw && item.gradeId === selectedGradeId) ? String(raw) : '';
}

export function normalizeInitialization(raw: unknown): InitializationState {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<InitializationState>;
  return {
    completedAt: Number(src.completedAt ?? 0),
    wizardVersion: Math.max(1, Number(src.wizardVersion ?? 1)),
    demoDataImported: src.demoDataImported === true,
    province: String(src.province ?? '').trim(),
    schoolName: String(src.schoolName ?? '').trim(),
    schoolFullName: String(src.schoolFullName ?? src.schoolName ?? '').trim(),
    schoolLogo: typeof src.schoolLogo === 'string' ? src.schoolLogo : '',
    ...(typeof src.schoolLogoOnDark === 'string' ? { schoolLogoOnDark: src.schoolLogoOnDark } : {}),
    ...(typeof src.schoolLogoOnLight === 'string' ? { schoolLogoOnLight: src.schoolLogoOnLight } : {}),
    ...(typeof src.schoolPrintLogo === 'string' ? { schoolPrintLogo: src.schoolPrintLogo } : {}),
    ...(src.filing !== undefined ? { filing: normalizeSiteFiling(src.filing) } : {}),
    subjectTrackModeEnabled: src.subjectTrackModeEnabled === true,
    seo: normalizeSeoSettings(src.seo),
  };
}
