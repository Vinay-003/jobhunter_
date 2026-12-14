/**
 * Skill normalizer — canonical alias map + normalize function.
 */

export const CANONICAL_SKILL_ALIASES: Record<string, string> = {
  // Languages
  python: 'Python', py: 'Python', python3: 'Python',
  java: 'Java',
  'c++': 'C++', cpp: 'C++', 'c/c++': 'C/C++', c: 'C',
  'c#': 'C#',
  sql: 'SQL', javascript: 'JavaScript', js: 'JavaScript',
  typescript: 'TypeScript', ts: 'TypeScript',
  go: 'Go', golang: 'Go', 'go lang': 'Go', 'go-lang': 'Go',
  rust: 'Rust',
  // JS ecosystem
  'node.js': 'Node.js', nodejs: 'Node.js', 'node js': 'Node.js',
  'react.js': 'React', reactjs: 'React', react: 'React',
  'vue.js': 'Vue.js', vuejs: 'Vue.js',
  'next.js': 'Next.js', nextjs: 'Next.js', next: 'Next.js',
  'express.js': 'Express', expressjs: 'Express', express: 'Express',
  nestjs: 'NestJS', 'nest.js': 'NestJS', 'nest js': 'NestJS',
  // Frameworks & DB
  fastapi: 'FastAPI', flask: 'Flask', django: 'Django',
  postgresql: 'PostgreSQL', postgres: 'PostgreSQL', psql: 'PostgreSQL',
  mongodb: 'MongoDB', mongo: 'MongoDB',
  mysql: 'MySQL', redis: 'Redis',
  // Cloud & Tools
  docker: 'Docker', kubernetes: 'Kubernetes', k8s: 'Kubernetes',
  aws: 'AWS', gcp: 'GCP', azure: 'Azure',
  ec2: 'AWS EC2', 'aws ec2': 'AWS EC2', s3: 'AWS S3', 'aws s3': 'AWS S3',
  lambda: 'AWS Lambda', 'aws lambda': 'AWS Lambda',
  git: 'Git', github: 'GitHub',
  postman: 'Postman', linux: 'Linux', supabase: 'Supabase', sagemaker: 'SageMaker', 'amazon sagemaker': 'SageMaker', drizzle: 'Drizzle', 'drizzle orm': 'Drizzle', oauth: 'OAuth', 'oauth 2.0': 'OAuth',
  playwright: 'Playwright', selenium: 'Selenium',
  // Web & Fullstack
  html: 'HTML', html5: 'HTML', css: 'CSS', css3: 'CSS',
  tailwind: 'Tailwind CSS', 'tailwind css': 'Tailwind CSS',
  sass: 'Sass', scss: 'Sass',
  graphql: 'GraphQL', mern: 'MERN Stack', 'mern stack': 'MERN Stack',
  rest: 'REST', 'rest api': 'REST', 'rest apis': 'REST', restful: 'REST', 'restful api': 'REST', 'restful apis': 'REST',
  'rest endpoint': 'REST', 'rest endpoints': 'REST', 'restful endpoint': 'REST', 'restful endpoints': 'REST',
  'rest service': 'REST', 'rest services': 'REST', 'restful service': 'REST', 'restful services': 'REST',
  'rest architecture': 'REST', 'rest web services': 'REST', 'restful web services': 'REST', 'restful architecture': 'REST',
  'rest client': 'REST', 'rest server': 'REST',
  'api design': 'API Design', 'api designing': 'API Design', 'rest api design': 'API Design', 'rest api designing': 'API Design',
  'api development': 'API Development', 'apis': 'API Design',
  // Platforms
  shopify: 'Shopify', razorpay: 'Razorpay',
  cloudinary: 'Cloudinary', render: 'Render',
  // CS & Architecture
  'data structures': 'Data Structures and Algorithms',
  dsa: 'Data Structures and Algorithms',
  oop: 'OOP', dbms: 'DBMS',
  'object-oriented programming': 'OOP', 'object oriented programming': 'OOP',
  'operating systems': 'Operating Systems', 'computer networks': 'Computer Networks',
  'system design': 'System Design', 'distributed systems': 'Distributed Systems',
  'ci/cd': 'CI/CD', '.net': '.NET', 'asp.net': 'ASP.NET', '.net core': '.NET Core', 'entity framework': 'Entity Framework',
  'spring boot': 'Spring Boot', spring: 'Spring Boot', 'spring mvc': 'Spring Boot', hibernate: 'Hibernate',
  terraform: 'Terraform', kafka: 'Kafka', 'apache kafka': 'Kafka',
  rabbitmq: 'RabbitMQ', celery: 'Celery', grpc: 'gRPC', microservices: 'Microservices', mulesoft: 'MuleSoft', uipath: 'UiPath', lightgbm: 'LightGBM', xgboost: 'XGBoost', 'computer vision': 'Computer Vision', 'deep learning': 'Deep Learning', elasticsearch: 'Elasticsearch',
  prometheus: 'Prometheus', grafana: 'Grafana', ansible: 'Ansible',
  'github actions': 'GitHub Actions', 'gitlab ci': 'GitLab CI',
  'pytorch': 'PyTorch', tensorflow: 'TensorFlow',
  // SAP & Enterprise
  abap: 'ABAP', 'sap abap': 'ABAP', 'oops abap': 'ABAP',
  sap: 'SAP', 'sap hana': 'SAP HANA', hana: 'SAP HANA',
  odata: 'OData', 'cds views': 'CDS', 'cds view': 'CDS', cds: 'CDS',
  bapi: 'BAPI', idoc: 'IDocs', idocs: 'IDocs', ricef: 'RICEF',
  fiori: 'SAP Fiori', 'sap fiori': 'SAP Fiori', sapui5: 'SAPUI5',
  btp: 'SAP BTP', 'sap btp': 'SAP BTP',
};

const aliasLowerMap = new Map<string, string>();
for (const [k, v] of Object.entries(CANONICAL_SKILL_ALIASES)) {
  aliasLowerMap.set(k.toLowerCase(), v);
}

/** All canonical skill names (values of alias map, deduped + sorted) */
export const CANONICAL_SKILLS: string[] = [...new Set(Object.values(CANONICAL_SKILL_ALIASES))].sort();

/** Normalize a single skill string to canonical form; returns original trimmed if no alias. */
export function normalizeSkill(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const lower = trimmed.toLowerCase();
  const canonical = aliasLowerMap.get(lower);
  if (canonical) return canonical;
  // Title-ish fallback: keep original with trimmed spaces but consistent casing for known? return trimmed
  return trimmed;
}

/** Normalize a list, dedupe by canonical value (case-insensitive for non-canonical). */
export function normalizeSkills(skills: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of skills) {
    const n = normalizeSkill(s);
    const key = n.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(n);
    }
  }
  return out;
}

/** Return canonical lookup map for extraction (normalized lower -> canonical). */
export function getAliasMap(): Map<string, string> {
  return new Map(aliasLowerMap);
}
