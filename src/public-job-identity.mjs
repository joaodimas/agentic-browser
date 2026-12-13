// Static public route policies only. Unknown parameters stay inside the parser;
// returned URLs are reconstructed from these constants and bounded public IDs.
export const PUBLIC_JOB_POLICIES = Object.freeze([
  { source:'higheredjobs', origin:'https://www.higheredjobs.com', hostname:'www.higheredjobs.com',
    path:'/faculty/details.cfm', queryKey:'jobcode', canonicalKey:'JobCode', idPattern:'^[0-9]{1,12}$' },
  { source:'joe', origin:'https://www.aeaweb.org', hostname:'www.aeaweb.org',
    path:'/joe/listing.php', queryKey:'joe_id', canonicalKey:'JOE_ID', idPattern:'^[0-9]{4}-(?:01|02)_[0-9]{1,12}$' },
  { source:'chronicle', origin:'https://jobs.chronicle.com', hostname:'jobs.chronicle.com',
    allowProtocolRelative:true, discardFragment:true,
    pathPattern:'^/job/([0-9]{1,12})/(-?[A-Za-z0-9][A-Za-z0-9_-]{0,199})/?$' },
  { source:'insidehighered', origin:'https://careers.insidehighered.com', hostname:'careers.insidehighered.com',
    allowProtocolRelative:true, discardFragment:true,
    pathPattern:'^/job/([0-9]{1,12})/(-?[A-Za-z0-9][A-Za-z0-9_-]{0,199})/?$' },
  { source:'linkedin', origin:'https://www.linkedin.com', hostname:'www.linkedin.com',
    pathPattern:'^/jobs/view/([1-9][0-9]{0,11})/?$', canonicalPathPrefix:'/jobs/view/',
    selectedPathPattern:'^/jobs/search(?:-results)?/?$', selectedQueryKey:'currentjobid',
    idPattern:'^[1-9][0-9]{0,11}$', discardFragment:true },
].map(Object.freeze));

export function publicJobMetadata(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw)) return {};
  let url;
  try { url = new URL(raw); } catch { return {}; }
  const authority = raw.match(/^https:\/\/([^/?#]*)/i)?.[1];
  const policy = PUBLIC_JOB_POLICIES.find(p => p.origin === url.origin);
  if (!policy || !authority || ![policy.hostname, policy.hostname+':443'].includes(authority.toLowerCase())
    || url.username || url.password || (url.hash && !policy.discardFragment)) return {};
  const selectedSearch = policy.selectedPathPattern && new RegExp(policy.selectedPathPattern).test(url.pathname);
  const queryKey = selectedSearch ? policy.selectedQueryKey : policy.queryKey;
  let code;
  if (queryKey) {
    if (!selectedSearch && url.pathname !== policy.path) return {};
    // Decoded/case-folded aliases count toward duplicate detection.
    const codes = [...url.searchParams].filter(([key]) => key.toLowerCase() === queryKey);
    if (codes.length !== 1 || !new RegExp(policy.idPattern).test(codes[0][1])) return {};
    code = codes[0][1];
    if (!selectedSearch) {
      return {
        public_job_identity: `${policy.source}:${code}`,
        canonical_job_url: `${policy.origin}${policy.path}?${policy.canonicalKey}=${code}`,
      };
    }
  } else {
    const match = new RegExp(policy.pathPattern).exec(url.pathname);
    if (!match || match[2]?.length > 200) return {};
    code = match[1];
    if (!policy.canonicalPathPrefix) {
      return { public_job_identity: `${policy.source}:${code}`,
        canonical_job_url: `${policy.origin}/job/${code}/${match[2]}/` };
    }
  }
  const canonical = `${policy.origin}${policy.canonicalPathPrefix}${code}/`;
  return {
    public_job_identity: `${policy.source}:${code}`,
    canonical_job_url: canonical,
  };
}

// Fixed categories let an owner diagnose a rejected public route without
// receiving its raw query, parameter names, values or credentials.
export function publicJobDiagnostics(raw) {
  if (publicJobMetadata(raw).public_job_identity) return {};
  let url;
  try { url = new URL(raw); } catch { return {}; }
  if (url.origin !== 'https://www.higheredjobs.com' || url.pathname !== '/faculty/details.cfm') return {};
  let reason;
  const entries = [...url.searchParams];
  const codes = entries.filter(([key]) => key.toLowerCase() === 'jobcode');
  if (url.username || url.password) reason = 'userinfo';
  else if (url.hash) reason = 'fragment';
  else if (!entries.length) reason = 'missing_query';
  else if (!codes.length) reason = 'jobcode_key_mismatch';
  else if (codes.length > 1) reason = 'duplicate_jobcode';
  else if (!/^[0-9]{1,12}$/.test(codes[0][1])) reason = 'nonnumeric_jobcode';
  else if (entries.length > 1) reason = 'extra_query_parameters';
  else reason = 'noncanonical_literal';
  return { public_job_metadata_rejection: reason };
}
