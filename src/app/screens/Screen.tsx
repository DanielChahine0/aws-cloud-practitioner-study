import type { ContentIndex } from '../../../schemas/chunks.ts';
import { pad2, type Route } from '../router.ts';
import { Home } from './Home.tsx';
import { lazyScreen } from './Lazy.tsx';
import { LessonPage } from './LessonPage.tsx';
import { ModulePage } from './ModulePage.tsx';
import { NotFound } from './NotFound.tsx';

// The runner of lesson checks, quizzes, focus quizzes and reviews loads through import() as well, but the app starts
// that load as it mounts, beside the content index, so a reload on a runner route paints it no later than before.
const RunnerScreen = lazyScreen(() => import('./Runner.tsx').then((m) => m.Runner));
export const preloadRunner = RunnerScreen.preload;
// Exam screens load on first use through import(), so their code stays out of the initial bundle.
const ExamScreen = lazyScreen(() => import('./Exam.tsx').then((m) => m.Exam));
const MocksScreen = lazyScreen(() => import('./Mocks.tsx').then((m) => m.Mocks));
const ResultsScreen = lazyScreen(() => import('./Results.tsx').then((m) => m.Results));
const LightningScreen = lazyScreen(() => import('./Lightning.tsx').then((m) => m.Lightning));
// The lab screen, its engine views and their copy load on first use too.
const LabScreen = lazyScreen(() => import('./Lab.tsx').then((m) => m.Lab));
// The mission screens and their flow load on first use too; the top bar's live chip is all missions add up front.
const MissionsScreen = lazyScreen(() => import('./MissionsPage.tsx').then((m) => m.MissionsPage));
const MissionScreen = lazyScreen(() => import('./MissionPage.tsx').then((m) => m.MissionPage));
const IncidentScreen = lazyScreen(() => import('./Incident.tsx').then((m) => m.Incident));
// The capstone, its editor and the plan export load on first use too (spec 6).
const ProjectScreen = lazyScreen(() => import('./Project.tsx').then((m) => m.Project));
// The Profile page, with its charts, backup and account controls, loads on first use too; App preloads it.
export const ProfileScreen = lazyScreen(() => import('./Profile.tsx').then((m) => m.Profile));
// The admin page, every user's progress, loads on first use too.
const AdminScreen = lazyScreen(() => import('./Admin.tsx').then((m) => m.Admin));

/** The screen for a route; the content index is always loaded by the time this renders. */
export function Screen({ route, idx }: { route: Route; idx: ContentIndex }) {
  switch (route.kind) {
    case 'home':
      return <Home idx={idx} />;
    case 'module':
      return <ModulePage idx={idx} module={route.module} />;
    case 'lesson':
      return <LessonPage idx={idx} module={route.module} slug={route.slug} anchor={route.anchor} />;
    case 'missions':
      return <MissionsScreen idx={idx} />;
    case 'mission':
      return <MissionScreen idx={idx} id={route.id} />;
    // Keyed by the route object, which every arrival replaces, so "Another quiz" on the quiz route starts afresh.
    case 'check':
      return (
        <RunnerScreen key={route} idx={idx} mode="check" scope={`m${pad2(route.module)}/${route.slug}`} />
      );
    case 'quiz':
      return <RunnerScreen key={route} idx={idx} mode="quiz" scope={`m${pad2(route.module)}`} />;
    case 'review':
      return <RunnerScreen key={route} idx={idx} mode="review" scope="review" />;
    case 'lightning':
      return <LightningScreen key={route} idx={idx} />;
    case 'boss':
      return <ExamScreen key={route} idx={idx} route={route} />;
    case 'mocks':
      return <MocksScreen idx={idx} />;
    case 'mock':
      return <ExamScreen key={route} idx={idx} route={route} />;
    case 'focus':
      return <RunnerScreen key={route} idx={idx} mode="focus" scope={route.scope} />;
    case 'results':
      return <ResultsScreen key={route} idx={idx} sid={route.sid} />;
    case 'lab':
      return <LabScreen key={route} idx={idx} route={route} />;
    case 'incident':
      return <IncidentScreen key={route} idx={idx} />;
    case 'project':
      return <ProjectScreen idx={idx} module={null} />;
    case 'decision':
      return <ProjectScreen idx={idx} module={route.module} />;
    case 'profile':
      return <ProfileScreen />;
    case 'admin':
      return <AdminScreen idx={idx} />;
    case 'not-found':
      return <NotFound hash={route.hash} />;
  }
}
