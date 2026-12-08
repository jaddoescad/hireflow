-- Calendar invitations use the Team email. Meet roles follow the verified sign-in identity.
create function public.hf_meet_cohost_emails(cid uuid)
returns table(email text) language sql stable security invoker set search_path='' as $$
 select distinct lower(trim(u.email))
 from public.hf_members m
 join auth.users u on u.id=m.user_id
 where m.company_id=cid and m.enabled and u.email_confirmed_at is not null and trim(u.email)<>''
$$;

revoke all on function public.hf_meet_cohost_emails(uuid) from public,anon,authenticated;
grant execute on function public.hf_meet_cohost_emails(uuid) to service_role;
