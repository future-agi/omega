// Rule 394: inspect the actual candidate source, never infer a store from an arm label.
// This bounded AST evaluator does not import/execute product code. Unknown syntax stops.
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
const digest=b=>createHash('sha256').update(b).digest('hex');
const composition='packages/core/src/harness-os/runtime/create-harness-os.ts';
export function sourceStores(tree,sha,receipt,persisted) {
  if(receipt.candidate_sha!==sha || !Array.isArray(receipt.source_files))throw Error('STORE_SOURCE_RECEIPT_REQUIRED');
  const ts=createRequire(path.join(tree,'package.json'))('typescript');
  const cache=new Map(),used=new Map();
  function read(relative) {
    if(!/^packages\/(core|memory)\/src\/[a-z0-9/-]+\.ts$/.test(relative))throw Error('STORE_SOURCE_PATH_REFUSED');
    if(cache.has(relative))return cache.get(relative);
    const p=path.join(tree,relative),bytes=fs.readFileSync(p),h=digest(bytes);
    const entries=receipt.source_files.filter(x=>x.path===relative);
    if(entries.length!==1||entries[0].sha256!==h)throw Error('STORE_SOURCE_DIGEST_MISMATCH:'+relative);
    const sf=ts.createSourceFile(relative,bytes.toString('utf8'),ts.ScriptTarget.Latest,true);
    if(sf.parseDiagnostics.length)throw Error('STORE_SOURCE_PARSE_FAILED');
    cache.set(relative,sf);used.set(relative,h);return sf;
  }
  function visit(node,predicate,found=[]) {if(predicate(node))found.push(node);ts.forEachChild(node,n=>{visit(n,predicate,found);});return found;}
  function specifier(from,spec) {
    if(spec==='@omega/memory/event-log')return 'packages/memory/src/event-log/index.ts';
    if(!spec.startsWith('.'))throw Error('UNSUPPORTED_STORE_IMPORT:'+spec);
    return path.posix.normalize(path.posix.join(path.posix.dirname(from),spec.replace(/\.js$/,'.ts')));
  }
  function locate(file,name,seen=new Set()) {
    const key=file+':'+name;if(seen.has(key))return null;seen.add(key);
    const sf=read(file);
    const declarations=sf.statements.filter(n=>(ts.isFunctionDeclaration(n)||ts.isClassDeclaration(n))&&n.name?.text===name);
    if(declarations.length===1)return {node:declarations[0],file,name,kind:ts.isClassDeclaration(declarations[0])?'class':'factory'};
    for(const n of sf.statements) {
      if(ts.isImportDeclaration(n)&&n.importClause?.namedBindings&&ts.isNamedImports(n.importClause.namedBindings)) {
        const el=n.importClause.namedBindings.elements.find(e=>e.name.text===name);
        if(el)return locate(specifier(file,n.moduleSpecifier.text),el.propertyName?.text??name,seen);
      }
      if(ts.isExportDeclaration(n)&&n.moduleSpecifier) {
        if(n.exportClause&&ts.isNamedExports(n.exportClause)) {
          const el=n.exportClause.elements.find(e=>e.name.text===name);
          if(!el)continue;
          const got=locate(specifier(file,n.moduleSpecifier.text),el.propertyName?.text??name,seen);if(got)return got;
        } else {
          const target=specifier(file,n.moduleSpecifier.text);
          // Only read a source re-export when its text declares/reexports the requested symbol.
          const targetText=read(target).text;
          if(!new RegExp('\\b'+name+'\\b').test(targetText))continue;
          const got=locate(target,name,seen);if(got)return got;
        }
      }
    }
    return null;
  }
  function implementation(declaration) {
    const constructors=(declaration.node.body?.statements??[]).filter(n=>ts.isReturnStatement(n)&&n.expression&&ts.isNewExpression(n.expression));
    if(constructors.length>1)throw Error('STORE_CONSTRUCTOR_AMBIGUOUS');
    if(constructors.length===1) {
      const name=constructors[0].expression.expression;
      if(!ts.isIdentifier(name))throw Error('STORE_CONSTRUCTOR_UNRESOLVED');
      const concrete=locate(declaration.file,name.text);
      if(!concrete||concrete.kind!=='class')throw Error('STORE_CLASS_UNRESOLVED');
      return concrete;
    }
    return declaration;
  }
  const sf=read(composition);
  const roots=sf.statements.filter(n=>ts.isFunctionDeclaration(n)&&visit(n,x=>ts.isVariableDeclaration(x)&&x.name.getText(sf)==='baseMemory').length===1);
  if(roots.length!==1)throw Error('COMPOSITION_SCOPE_AMBIGUOUS');
  const vars=visit(roots[0],n=>ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name));
  const values=new Map([['options',persisted?{rootDir:'/measured-root'}:{}],['undefined',undefined],['now',null],['nowIso',null]]);
  const resolving=new Set();
  function variable(name) {
    if(values.has(name))return values.get(name);
    if(resolving.has(name))throw Error('STORE_SOURCE_CYCLE');resolving.add(name);
    let value;
    if(name==='memoryFilePath') {
      const assignments=visit(sf,n=>ts.isIfStatement(n)&&visit(n.thenStatement,x=>ts.isBinaryExpression(x)&&x.left.getText(sf)==='memoryFilePath'&&x.operatorToken.kind===ts.SyntaxKind.EqualsToken).length>0);
      if(assignments.length!==1)throw Error('MEMORY_PATH_BINDING_DRIFT');
      const stmt=assignments[0];
      if(evaluate(stmt.expression)) {
        const a=visit(stmt.thenStatement,n=>ts.isBinaryExpression(n)&&n.left.getText(sf)==='memoryFilePath'&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken);
        if(a.length!==1)throw Error('MEMORY_PATH_BINDING_DRIFT');value=evaluate(a[0].right);
      }
    } else {
      const matches=vars.filter(n=>n.name.text===name);
      if(matches.length!==1||!matches[0].initializer)throw Error('STORE_BINDING_AMBIGUOUS:'+name);
      value=evaluate(matches[0].initializer);
    }
    resolving.delete(name);values.set(name,value);return value;
  }
  function evaluate(n) {
    if(ts.isParenthesizedExpression(n)||ts.isAsExpression(n))return evaluate(n.expression);
    if(ts.isIdentifier(n))return variable(n.text);
    if(ts.isStringLiteral(n)||ts.isNumericLiteral(n))return ts.isNumericLiteral(n)?Number(n.text):n.text;
    if(n.kind===ts.SyntaxKind.TrueKeyword)return true;
    if(n.kind===ts.SyntaxKind.FalseKeyword)return false;
    if(ts.isPropertyAccessExpression(n))return evaluate(n.expression)?.[n.name.text];
    if(ts.isConditionalExpression(n))return evaluate(n.condition)?evaluate(n.whenTrue):evaluate(n.whenFalse);
    if(ts.isBinaryExpression(n)) {
      const left=evaluate(n.left),op=n.operatorToken.kind;
      if(op===ts.SyntaxKind.AmpersandAmpersandToken)return left&&evaluate(n.right);
      if(op===ts.SyntaxKind.QuestionQuestionToken)return left??evaluate(n.right);
      if(op===ts.SyntaxKind.EqualsEqualsEqualsToken)return left===evaluate(n.right);
      if(op===ts.SyntaxKind.ExclamationEqualsEqualsToken)return left!==evaluate(n.right);
    }
    if(ts.isObjectLiteralExpression(n)) {
      const v={};for(const p of n.properties) {
        if(ts.isSpreadAssignment(p))Object.assign(v,evaluate(p.expression));
        else if(ts.isPropertyAssignment(p))v[p.name.getText(sf).replace(/^['"]|['"]$/g,'')]=ts.isArrowFunction(p.initializer)?null:evaluate(p.initializer);
        else if(ts.isShorthandPropertyAssignment(p))v[p.name.text]=variable(p.name.text);
        else throw Error('STORE_OBJECT_SYNTAX_DRIFT');
      }return v;
    }
    if(ts.isCallExpression(n)) {
      const name=n.expression.getText(sf),args=n.arguments.map(evaluate);
      if(name==='path.join')return path.posix.join(...args);
      if(name==='path.resolve')return path.posix.resolve(...args);
      if(!ts.isIdentifier(n.expression))throw Error('STORE_CALL_SYNTAX_DRIFT');
      return {factory:name,args};
    }
    throw Error('STORE_SOURCE_UNSUPPORTED:'+ts.SyntaxKind[n.kind]);
  }
  const stores=[];
  for(const [role,binding,index] of [['processes','processes',0],['promotion','ledger',1],['memory','baseMemory',0],['queue','workQueue',0]]) {
    const selected=variable(binding),config=selected.args?.[index];
    if(!config||typeof config!=='object')throw Error('STORE_OPTIONS_UNRESOLVED');
    // No registered arm supplies an external/SQLite store. Refuse a changed composition, do not silently switch it.
    if(config.eventStore||config.entryStore||config.snapshotStore)throw Error('REGISTERED_BACKEND_CHANGED');
    const filename=config.filePath??config.snapshotPath;
    if((filename!==undefined)!==persisted)throw Error('REGISTERED_PERSISTENCE_DEFAULT_CHANGED');
    if(filename!==undefined&&!/\.(json|jsonl)$/.test(filename))throw Error('STORE_BACKEND_UNCLASSIFIED');
    let declaration=locate(composition,selected.factory);
    if(!declaration)throw Error('STORE_DECLARATION_MISSING');
    if(role==='processes') {
      const calls=filename?visit(declaration.node,n=>ts.isCallExpression(n)&&n.arguments.length===1&&n.arguments[0].getText()==='options.snapshotPath'):
        visit(declaration.node,n=>ts.isVariableDeclaration(n)&&n.name.getText()==='memoryKernel').map(n=>n.initializer);
      if(calls.length!==1||!ts.isCallExpression(calls[0])||!ts.isIdentifier(calls[0].expression))throw Error('PROCESS_STORE_BINDING_DRIFT');
      declaration=locate(declaration.file,calls[0].expression.text);
      if(!declaration)throw Error('PROCESS_STORE_DECLARATION_MISSING');
    }
    declaration=implementation(declaration);
    const body=declaration.node.getText(read(declaration.file));
    const property=config.snapshotPath?'snapshotPath':'filePath';
    if(filename&&!new RegExp('\\b'+property+'\\b').test(body))throw Error('STORE_BACKEND_SOURCE_MISMATCH');
    stores.push({role,store_class:declaration.name,implementation_kind:declaration.kind,
      backend:filename?'File JSON':'in-memory',file_format:filename?.endsWith('.jsonl')?'JSONL':filename?'JSON':null,
      source_path:declaration.file,source_commit:sha,source_sha256:used.get(declaration.file),
      composition_path:composition,composition_sha256:used.get(composition),binding,
      configuration:filename?{[property]:filename}:{},measurement_role:'candidate-store'});
  }
  let artifact=locate('packages/core/src/harness-os-artifact-fs.ts','createArtifactFs');
  if(!artifact)throw Error('ARTIFACT_SOURCE_UNRESOLVED');
  artifact=implementation(artifact);
  const literals=visit(artifact.node,n=>ts.isStringLiteral(n)).map(n=>n.text);
  const artifactCalls=visit(artifact.node,n=>ts.isCallExpression(n)).map(n=>n.expression.getText());
  if(!artifactCalls.includes('writeFile')||!artifactCalls.includes('rename')||!artifactCalls.includes('this.pathForHash'))throw Error('ARTIFACT_BACKEND_UNCLASSIFIED');
  // The actual source class writes byte content to hash-derived files; it is not a JSON map.
  stores.push({role:'artifact',store_class:artifact.name,implementation_kind:artifact.kind,backend:'filesystem blobs',file_format:'content-addressed blobs',source_path:artifact.file,source_commit:sha,source_sha256:used.get(artifact.file),composition_path:composition,composition_sha256:used.get(composition),binding:'createArtifactFs({root})',measurement_role:'candidate-store',source_literal_count:literals.length});
  const policy=locate('packages/core/src/harness-os-promotion-kernel.ts','decidePromotion');
  if(!policy)throw Error('POLICY_SOURCE_UNRESOLVED');
  const pure={role:'policy',store_class:policy.name,implementation_kind:'pure-function-no-store',backend:'in-memory',file_format:null,source_path:policy.file,source_commit:sha,source_sha256:used.get(policy.file),composition_path:composition,composition_sha256:used.get(composition),binding:'decidePromotion',measurement_role:'no-persistence'};
  return {stores,pure,source_files:[...used].map(([path,sha256])=>({path,sha256}))};
}
