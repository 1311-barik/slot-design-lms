-- Замечание Supabase Security Advisor: у функций должен быть закреплён search_path. Поведение не меняется.
alter function lms.actor() set search_path = '';
alter function lms.immutable_record() set search_path = '';
