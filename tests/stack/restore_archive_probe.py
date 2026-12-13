"""Full offline recovery into new roots, with no installs or credential transfers."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import zipfile

root=Path(__file__).resolve().parents[2]
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('bundle')
parser.add_argument('--target', required=True, help='New empty directory for this isolated restore test')
parser.add_argument('--report', type=Path, help='Write summary evidence outside the restored data')
args=parser.parse_args()
bundle=Path(args.bundle).resolve()
target=Path(args.target).resolve()
assert not target.exists(), 'Restore probe requires a new, empty target'
with zipfile.ZipFile(bundle) as archive:
    manifest=json.loads(archive.read('manifest.json'))
    state=json.loads(archive.read('state.json'))
    if any(record.get('present') and record.get('mode') == 'git'
           and (record.get('git_bundle') or {}).get('file') not in archive.namelist()
           for record in state['components']):
        raise RuntimeError('Archive lacks an offline Git bundle for a present component')
override={
    'SNARK_PROCESS_ROOT':target/'Process', 'SNARK_APPS_ROOT':target/'Apps',
    'SNARKROUTE_ROOT':target/'Process/SnarkRoute', 'PERSONA_HOME':target/'PersonaCore',
    'SNARKBRIDGE_ROOT':target/'SnarkBridge', 'SNARK_AI_ROOT':target/'AI',
    'SNARK_MIXAR_PROFILE':target/'Profile/Mixar/Mixar/5.2',
    'SNARK_MIXAR_INSTALL':target/'Apps/Jabberwock Mixar Runtime',
    'SNARK_MIXAR_SOURCE':target/'Apps/Jabberwock Mixar Source',
    'SNARK_MIXAR_BACKEND':target/'Apps/Jabberwock Mixar Local',
    'SNARK_JABBER_BLENDER':target/'Apps/Jabberwock Blender',
    'SNARK_ARCENGINE':target/'AI/ArcEngine','SNARK_HOLLYWOOD':target/'Apps/Hollywood_2.0',
    'SNARK_FREETOKEN':target/'AI/FreeToken Desktop','SNARK_BONSAI':target/'AI/Bonsai-demo',
    'SNARK_AE_PANEL':target/'Profile/Adobe/CEP/extensions/com.snarkroute.aftereffects',
    'SNARK_REGISTRY_PATH':target/'LocalAppData/SnarkRoute/service-registry.json',
    'LOCALAPPDATA':target/'LocalAppData','APPDATA':target/'Profile',
}
for name in manifest['variables']:
    os.environ.pop(name, None)
for name in tuple(os.environ):
    if name.startswith('GIT_'):
        os.environ.pop(name)
os.environ.update({name:str(path.resolve()) for name,path in override.items()})
os.environ.update(GIT_ALLOW_PROTOCOL='file', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)
os.environ['SNARKROUTE_PORT_REGISTRY'] = str(override['SNARKROUTE_ROOT']/'service-endpoints.json')
spec=importlib.util.spec_from_file_location('audit_snarkdeploy',root/'deploy/snarkdeploy/snarkdeploy.py')
deploy=importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
paths={item['id']:Path(deploy.expand(item['path'],manifest['variables'])).resolve() for item in manifest['components']}
if any(not path.is_relative_to(target) for path in paths.values()):
    raise RuntimeError('An archive component resolves outside the rehearsal root')
for variable in ('SNARKROUTE_ROOT','SNARK_REGISTRY_PATH'):
    path=Path(deploy.expand('{{'+variable+'}}',manifest['variables'])).resolve()
    if not path.is_relative_to(target):
        raise RuntimeError(f'{variable} resolves outside the rehearsal root')
(target/'git-template').mkdir(parents=True, exist_ok=False)
os.environ['GIT_TEMPLATE_DIR']=str(target/'git-template')
if deploy.restore(SimpleNamespace(bundle=str(bundle),dry_run=False,offline=True)) != 0:
    raise RuntimeError('Offline restore failed')
registry_path=override['SNARKROUTE_ROOT']/'service-endpoints.json'
registry=json.loads(registry_path.read_text(encoding='utf-8'))
aliases={'tove':'tove','factory':'factory','buzha':'buzha','cozyclay':'cozyclay',
         'yue2_studio':'yue2-studio','dance2music':'dance2music','qwen4_home':'qwen4'}
changed=False
for name,value in registry['paths'].items():
    path=Path(value)
    path=(path if path.is_absolute() else registry_path.parent/path).resolve()
    if path.is_relative_to(target):
        continue
    component=aliases.get(name)
    if component not in paths:
        raise RuntimeError(f'No isolated registry path for {name}')
    registry['paths'][name]=str(paths[component])
    changed=True
if changed:
    registry_path.write_text(json.dumps(registry,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
pointer=override['LOCALAPPDATA']/'SnarkDream/service-endpoints.path'
assert Path(pointer.read_text()).resolve()==registry_path.resolve()
assert not (override['LOCALAPPDATA']/'SnarkDream/mixar_bridge_rpc.dpapi').exists()
assert not (override['PERSONA_HOME']/'config/secrets.extension-token').exists()
git_commits={}
for record in state['components']:
    if not record.get('present'):
        continue
    path=paths[record['id']]
    if not path.is_dir():
        raise RuntimeError(f'Missing restored component {record["id"]}')
    if record['mode']=='git':
        actual=subprocess.check_output(['git','rev-parse','HEAD'],cwd=path,text=True).strip()
        if actual != record['commit']:
            raise RuntimeError(f'Restored commit mismatch for {record["id"]}')
        git_commits[record['id']]=actual
proof={'test':'L-full-offline-restore','archive':str(bundle),'archiveSha256':deploy.sha256_file(bundle),
    'target':str(target.resolve()),'componentsRestored':sum(bool(c.get('present')) for c in state['components']),
    'registryPathsConfinedToNewRoots':True,'pointerRelocated':True,'credentialsTransferred':False,
    'sourceCommits':git_commits,
    'factoryLaunch':'pending','fullDependencyInstall':'not performed'}
(target/'restore-result.json').write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding='utf-8')
if args.report:
    with args.report.open('x',encoding='utf-8') as report:
        json.dump(proof,report,ensure_ascii=False,indent=2)
print(json.dumps(proof,ensure_ascii=False))
