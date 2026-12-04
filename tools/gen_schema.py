import re, json, glob, os, collections
SRC='/tmp/claude-0/-home-claude/4287d9e3-8a31-5833-b6a1-61575948adb1/scratchpad/repo/the-system-main/base44/entities'
OUT='/tmp/claude-0/-home-claude/4287d9e3-8a31-5833-b6a1-61575948adb1/scratchpad/build/out'
def load(p):
    t=open(p,encoding='utf-8').read(); out=[];i=0;n=len(t);instr=False
    while i<n:
        c=t[i]
        if instr:
            out.append(c)
            if c=='\\': out.append(t[i+1]); i+=1
            elif c=='"': instr=False
        else:
            if c=='"': instr=True; out.append(c)
            elif t.startswith('//',i):
                while i<n and t[i]!='\n': i+=1
                continue
            elif t.startswith('/*',i): i=t.index('*/',i)+2; continue
            else: out.append(c)
        i+=1
    return json.loads(re.sub(r',(\s*[}\]])',r'\1',''.join(out)))
def snake(n): return re.sub(r'(?<!^)(?=[A-Z])','_',n).lower()
ents={}; rls={}; sql=[]
sql.append('-- Generated from base44/entities/*.jsonc. One table per entity, Base44 document model:\n-- fixed columns + the record body in "data" (jsonb), so every existing filter keeps working.\n')
for p in sorted(glob.glob(SRC+'/*.jsonc')):
    d=load(p); name=d['name']; t='e_'+snake(name)
    ents[name]={'table':t,'required':d.get('required',[]),'fields':{k:{'type':v.get('type'),'enum':v.get('enum'),'default':v.get('default')} for k,v in d.get('properties',{}).items()}}
    rls[name]=d.get('rls')
    sql.append(f'CREATE TABLE {t} (\n  id text PRIMARY KEY,\n  created_date timestamptz NOT NULL DEFAULT now(),\n  updated_date timestamptz NOT NULL DEFAULT now(),\n  created_by text,\n  created_by_id text,\n  is_sample boolean NOT NULL DEFAULT false,\n  data jsonb NOT NULL DEFAULT \'{{}}\'::jsonb\n);')
    sql.append(f'CREATE INDEX {t}_created_idx ON {t} (created_date DESC);')
    sql.append(f'CREATE INDEX {t}_data_gin ON {t} USING gin (data jsonb_path_ops);')
    # unique-key style lookups used everywhere (key / *_id fields) get btree expression indexes
    for f in d.get('properties',{}):
        if f in ('key','symbol','owner_user_id','user_id','signal_id','group_id','status','pair'):
            sql.append(f'CREATE INDEX {t}_{f}_idx ON {t} ((data->>\'{f}\'));')
    sql.append('')
open(OUT+'/schema.sql','w').write('\n'.join(sql))
json.dump(ents,open(OUT+'/entities.json','w'),indent=1)
json.dump(rls,open(OUT+'/rls.json','w'),indent=1)
print(len(ents),'entities ->',len(sql),'sql lines')
