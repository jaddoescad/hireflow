-- Calls, texts and emails per candidate for the hiring board cards, in both directions. Counted in the
-- database so the cards do not depend on the most recent activities the workspace loads. A call is
-- answered when Quo reports an answer time.
create function public.hf_candidate_outreach(cid uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
 if not hf_private.has_access(cid) then raise exception 'Company access denied'; end if;
 select coalesce(jsonb_object_agg(candidate_id,jsonb_build_object('calls',calls,'answered',answered,
  'texts',texts,'texts_in',texts_in,'emails',emails,'emails_in',emails_in)),'{}'::jsonb)
 into result from (
  select candidate_id,
   count(*) filter(where kind='call') as calls,
   count(*) filter(where kind='call' and nullif(metadata->>'answered_at','') is not null) as answered,
   count(*) filter(where kind='sms') as texts,
   count(*) filter(where kind='sms' and direction='incoming') as texts_in,
   count(*) filter(where kind='email') as emails,
   count(*) filter(where kind='email' and direction='incoming') as emails_in
  from public.hf_activities
  where company_id=cid and candidate_id is not null and kind in ('call','sms','email')
  group by candidate_id) counts;
 return result;
end $$;
revoke all on function public.hf_candidate_outreach(uuid) from public,anon;
grant execute on function public.hf_candidate_outreach(uuid) to authenticated;
