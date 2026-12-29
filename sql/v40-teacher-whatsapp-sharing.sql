-- =====================================================================
-- SRMS v40 - Class teachers send their own class results on WhatsApp
-- =====================================================================
-- ADDITIVE ONLY. Nothing existing is changed, dropped or rewritten.
-- Safe to run more than once.
--
-- WHAT IT ADDS
--   1. TABLE   public.result_share_log   - one row each time a result link is opened in
--                                          WhatsApp (who, which student, when)
--   2. POLICY  result_share_log_select   - read access only (sender, school admin, the
--                                          student's form master). No direct writes at all.
--   3. FUNCTION form_master_get_result_link(student)  - returns the verification link token for
--                                          ONE student; only for the form master of that
--                                          student's class (or a school admin) and only when
--                                          that student has published results
--   4. FUNCTION form_master_log_result_share(student) - records a send; non-admins are capped
--                                          at 60 sends per rolling 24 hours (server-side backstop)
--   5. FUNCTION form_master_undo_result_share(student) - lets the sender remove their own
--                                          latest record (e.g. they closed WhatsApp without sending)
--
-- TABLES THAT ARE READ BUT NOT CHANGED: students, results, academic_sessions,
--   profiles, teachers. report_verifications gets one row per student/session
--   (exactly what the Result template page already creates for the admin).
--
-- REVERSIBLE:  drop function public.form_master_get_result_link(<student id type>);
--              drop function public.form_master_log_result_share(<student id type>);
--              drop function public.form_master_undo_result_share(<student id type>);
--              drop table public.result_share_log;
--   (Dropping them only turns the sharing feature off; no result data is touched.)
--
-- Column types are read from your existing tables so this works whether your ids are
-- uuid or bigint.
-- =====================================================================

do $mig$
declare
  t_student text;
  t_school  text;
  t_session text;
begin
  select format_type(a.atttypid, a.atttypmod) into t_student
    from pg_attribute a
   where a.attrelid = 'public.students'::regclass and a.attname = 'id' and not a.attisdropped;
  select format_type(a.atttypid, a.atttypmod) into t_school
    from pg_attribute a
   where a.attrelid = 'public.students'::regclass and a.attname = 'school_id' and not a.attisdropped;
  select format_type(a.atttypid, a.atttypmod) into t_session
    from pg_attribute a
   where a.attrelid = 'public.academic_sessions'::regclass and a.attname = 'id' and not a.attisdropped;

  -- 1. log table -----------------------------------------------------
  execute format($sql$
    create table if not exists public.result_share_log (
      id           bigint generated always as identity primary key,
      school_id    %1$s not null,
      student_id   %2$s not null references public.students(id) on delete cascade,
      session_id   %3$s not null,
      sent_by      uuid not null default auth.uid(),
      sent_by_name text,
      sent_at      timestamptz not null default now()
    )
  $sql$, t_school, t_student, t_session);

  execute 'create index if not exists result_share_log_student_idx on public.result_share_log (student_id, session_id)';
  execute 'create index if not exists result_share_log_sender_idx  on public.result_share_log (sent_by, sent_at)';

  -- 2. read-only access via RLS (no insert/update/delete policy = no direct writes) ----
  execute 'alter table public.result_share_log enable row level security';
  execute 'drop policy if exists result_share_log_select on public.result_share_log';
  execute $sql$
    create policy result_share_log_select on public.result_share_log
      for select to authenticated
      using (
        sent_by = auth.uid()
        or exists (select 1 from public.profiles p
                    where p.id = auth.uid() and p.role = 'admin'
                      and p.school_id = result_share_log.school_id)
        or exists (select 1 from public.teachers t
                    join public.students s on s.class_id = t.form_master_class_id
                   where t.profile_id = auth.uid() and s.id = result_share_log.student_id)
      )
  $sql$;
  execute 'revoke all on public.result_share_log from anon';
  execute 'revoke insert, update, delete on public.result_share_log from authenticated';

  -- 3. get the verification link token for one student ---------------------
  execute format($sql$
    create or replace function public.form_master_get_result_link(p_student_id %1$s)
    returns text
    language plpgsql
    security definer
    set search_path = public
    as $fn$
    declare
      v_student record;
      v_session record;
      v_token   text;
    begin
      select s.id, s.school_id, s.class_id into v_student
        from public.students s where s.id = p_student_id;
      if not found then raise exception 'Student not found'; end if;

      if not (
        exists (select 1 from public.profiles p
                 where p.id = auth.uid() and p.role = 'admin' and p.school_id = v_student.school_id)
        or exists (select 1 from public.teachers t
                    where t.profile_id = auth.uid() and t.form_master_class_id = v_student.class_id)
      ) then
        raise exception 'Not allowed: you are not the form master of this student''s class';
      end if;

      select a.id into v_session from public.academic_sessions a
       where a.school_id = v_student.school_id and a.is_active = true limit 1;
      if not found then raise exception 'No active academic session'; end if;

      if not exists (select 1 from public.results r
                      where r.student_id = p_student_id and r.session_id = v_session.id
                        and r.status = 'published') then
        raise exception 'Results are not published yet';
      end if;

      select rv.token::text into v_token from public.report_verifications rv
       where rv.student_id = p_student_id and rv.session_id = v_session.id limit 1;

      if v_token is null then
        insert into public.report_verifications (school_id, student_id, session_id)
        values (v_student.school_id, p_student_id, v_session.id)
        returning token::text into v_token;
      end if;

      return v_token;
    end;
    $fn$
  $sql$, t_student);

  -- 4. record a send (with a server-side backstop cap) -----------------------
  execute format($sql$
    create or replace function public.form_master_log_result_share(p_student_id %1$s)
    returns timestamptz
    language plpgsql
    security definer
    set search_path = public
    as $fn$
    declare
      v_student  record;
      v_session  record;
      v_is_admin boolean;
      v_name     text;
      v_sent_at  timestamptz;
    begin
      select s.id, s.school_id, s.class_id into v_student
        from public.students s where s.id = p_student_id;
      if not found then raise exception 'Student not found'; end if;

      v_is_admin := exists (select 1 from public.profiles p
                             where p.id = auth.uid() and p.role = 'admin'
                               and p.school_id = v_student.school_id);

      if not (v_is_admin or exists (select 1 from public.teachers t
                                     where t.profile_id = auth.uid()
                                       and t.form_master_class_id = v_student.class_id)) then
        raise exception 'Not allowed: you are not the form master of this student''s class';
      end if;

      if not v_is_admin and (select count(*) from public.result_share_log l
                              where l.sent_by = auth.uid()
                                and l.sent_at > now() - interval '24 hours') >= 60 then
        raise exception 'Daily sending limit reached. Please continue tomorrow.';
      end if;

      select a.id into v_session from public.academic_sessions a
       where a.school_id = v_student.school_id and a.is_active = true limit 1;
      if not found then raise exception 'No active academic session'; end if;

      select coalesce((select t.name from public.teachers t where t.profile_id = auth.uid() limit 1),
                      (select p.name from public.profiles p where p.id = auth.uid()))
        into v_name;

      insert into public.result_share_log (school_id, student_id, session_id, sent_by, sent_by_name)
      values (v_student.school_id, p_student_id, v_session.id, auth.uid(), v_name)
      returning sent_at into v_sent_at;

      return v_sent_at;
    end;
    $fn$
  $sql$, t_student);

  -- 5. undo my latest record for a student -------------------------------------
  execute format($sql$
    create or replace function public.form_master_undo_result_share(p_student_id %1$s)
    returns void
    language plpgsql
    security definer
    set search_path = public
    as $fn$
    begin
      delete from public.result_share_log
       where id = (select l.id from public.result_share_log l
                    where l.student_id = p_student_id and l.sent_by = auth.uid()
                    order by l.sent_at desc limit 1);
    end;
    $fn$
  $sql$, t_student);

  -- 6. who may call the functions ---------------------------------------------
  execute format('revoke all on function public.form_master_get_result_link(%1$s) from public, anon', t_student);
  execute format('revoke all on function public.form_master_log_result_share(%1$s) from public, anon', t_student);
  execute format('revoke all on function public.form_master_undo_result_share(%1$s) from public, anon', t_student);
  execute format('grant execute on function public.form_master_get_result_link(%1$s) to authenticated', t_student);
  execute format('grant execute on function public.form_master_log_result_share(%1$s) to authenticated', t_student);
  execute format('grant execute on function public.form_master_undo_result_share(%1$s) to authenticated', t_student);
end
$mig$;

-- Make the API see the new table/functions straight away
notify pgrst, 'reload schema';
