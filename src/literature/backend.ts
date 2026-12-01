import { Type } from 'typebox';
import { LiteratureQuerySchema, weknoraConfig } from './weknora.ts';

export const BackendQuerySchema = Type.Object({
  ...LiteratureQuerySchema.properties,
  backend: Type.Optional(Type.Union([Type.Literal('local'), Type.Literal('weknora')])),
}, { additionalProperties: false });

export function selectLiteratureBackend(requested?: string, mode: 'index' | 'search' = 'search') {
  if (requested === 'local') return { name: 'local' as const };
  if (requested && requested !== 'weknora') throw new Error('--backend 只接受 local 或 weknora');
  const config = weknoraConfig(mode);
  if (config) return { name: 'weknora' as const, config };
  if (requested) throw new Error('请先配置 WeKnora 服务地址、知识库 ID 和 API Key');
  return { name: 'local' as const };
}
