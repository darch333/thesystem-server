-- Generated from base44/entities/*.jsonc. One table per entity, Base44 document model:
-- fixed columns + the record body in "data" (jsonb), so every existing filter keeps working.

CREATE TABLE e_access_audit (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_access_audit_created_idx ON e_access_audit (created_date DESC);
CREATE INDEX e_access_audit_data_gin ON e_access_audit USING gin (data jsonb_path_ops);
CREATE INDEX e_access_audit_group_id_idx ON e_access_audit ((data->>'group_id'));

CREATE TABLE e_achievement_award (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_achievement_award_created_idx ON e_achievement_award (created_date DESC);
CREATE INDEX e_achievement_award_data_gin ON e_achievement_award USING gin (data jsonb_path_ops);
CREATE INDEX e_achievement_award_owner_user_id_idx ON e_achievement_award ((data->>'owner_user_id'));

CREATE TABLE e_admin_audit_log (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_admin_audit_log_created_idx ON e_admin_audit_log (created_date DESC);
CREATE INDEX e_admin_audit_log_data_gin ON e_admin_audit_log USING gin (data jsonb_path_ops);

CREATE TABLE e_admin_invite (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_admin_invite_created_idx ON e_admin_invite (created_date DESC);
CREATE INDEX e_admin_invite_data_gin ON e_admin_invite USING gin (data jsonb_path_ops);
CREATE INDEX e_admin_invite_group_id_idx ON e_admin_invite ((data->>'group_id'));
CREATE INDEX e_admin_invite_status_idx ON e_admin_invite ((data->>'status'));

CREATE TABLE e_auto_copy_account (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_copy_account_created_idx ON e_auto_copy_account (created_date DESC);
CREATE INDEX e_auto_copy_account_data_gin ON e_auto_copy_account USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_copy_account_owner_user_id_idx ON e_auto_copy_account ((data->>'owner_user_id'));
CREATE INDEX e_auto_copy_account_status_idx ON e_auto_copy_account ((data->>'status'));

CREATE TABLE e_auto_copy_order (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_copy_order_created_idx ON e_auto_copy_order (created_date DESC);
CREATE INDEX e_auto_copy_order_data_gin ON e_auto_copy_order USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_copy_order_signal_id_idx ON e_auto_copy_order ((data->>'signal_id'));
CREATE INDEX e_auto_copy_order_owner_user_id_idx ON e_auto_copy_order ((data->>'owner_user_id'));
CREATE INDEX e_auto_copy_order_pair_idx ON e_auto_copy_order ((data->>'pair'));
CREATE INDEX e_auto_copy_order_status_idx ON e_auto_copy_order ((data->>'status'));

CREATE TABLE e_auto_exec_account (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_exec_account_created_idx ON e_auto_exec_account (created_date DESC);
CREATE INDEX e_auto_exec_account_data_gin ON e_auto_exec_account USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_exec_account_key_idx ON e_auto_exec_account ((data->>'key'));
CREATE INDEX e_auto_exec_account_owner_user_id_idx ON e_auto_exec_account ((data->>'owner_user_id'));

CREATE TABLE e_auto_exec_event (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_exec_event_created_idx ON e_auto_exec_event (created_date DESC);
CREATE INDEX e_auto_exec_event_data_gin ON e_auto_exec_event USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_exec_event_key_idx ON e_auto_exec_event ((data->>'key'));
CREATE INDEX e_auto_exec_event_status_idx ON e_auto_exec_event ((data->>'status'));
CREATE INDEX e_auto_exec_event_signal_id_idx ON e_auto_exec_event ((data->>'signal_id'));

CREATE TABLE e_auto_exec_order (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_exec_order_created_idx ON e_auto_exec_order (created_date DESC);
CREATE INDEX e_auto_exec_order_data_gin ON e_auto_exec_order USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_exec_order_owner_user_id_idx ON e_auto_exec_order ((data->>'owner_user_id'));
CREATE INDEX e_auto_exec_order_signal_id_idx ON e_auto_exec_order ((data->>'signal_id'));
CREATE INDEX e_auto_exec_order_pair_idx ON e_auto_exec_order ((data->>'pair'));
CREATE INDEX e_auto_exec_order_status_idx ON e_auto_exec_order ((data->>'status'));

CREATE TABLE e_auto_exec_setting (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_exec_setting_created_idx ON e_auto_exec_setting (created_date DESC);
CREATE INDEX e_auto_exec_setting_data_gin ON e_auto_exec_setting USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_exec_setting_key_idx ON e_auto_exec_setting ((data->>'key'));
CREATE INDEX e_auto_exec_setting_owner_user_id_idx ON e_auto_exec_setting ((data->>'owner_user_id'));

CREATE TABLE e_auto_reconnect_setting (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_auto_reconnect_setting_created_idx ON e_auto_reconnect_setting (created_date DESC);
CREATE INDEX e_auto_reconnect_setting_data_gin ON e_auto_reconnect_setting USING gin (data jsonb_path_ops);
CREATE INDEX e_auto_reconnect_setting_key_idx ON e_auto_reconnect_setting ((data->>'key'));

CREATE TABLE e_broker_account (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_broker_account_created_idx ON e_broker_account (created_date DESC);
CREATE INDEX e_broker_account_data_gin ON e_broker_account USING gin (data jsonb_path_ops);
CREATE INDEX e_broker_account_status_idx ON e_broker_account ((data->>'status'));

CREATE TABLE e_broker_symbol (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_broker_symbol_created_idx ON e_broker_symbol (created_date DESC);
CREATE INDEX e_broker_symbol_data_gin ON e_broker_symbol USING gin (data jsonb_path_ops);

CREATE TABLE e_challenge (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_challenge_created_idx ON e_challenge (created_date DESC);
CREATE INDEX e_challenge_data_gin ON e_challenge USING gin (data jsonb_path_ops);
CREATE INDEX e_challenge_owner_user_id_idx ON e_challenge ((data->>'owner_user_id'));
CREATE INDEX e_challenge_group_id_idx ON e_challenge ((data->>'group_id'));
CREATE INDEX e_challenge_status_idx ON e_challenge ((data->>'status'));

CREATE TABLE e_challenge_trade (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_challenge_trade_created_idx ON e_challenge_trade (created_date DESC);
CREATE INDEX e_challenge_trade_data_gin ON e_challenge_trade USING gin (data jsonb_path_ops);
CREATE INDEX e_challenge_trade_owner_user_id_idx ON e_challenge_trade ((data->>'owner_user_id'));
CREATE INDEX e_challenge_trade_symbol_idx ON e_challenge_trade ((data->>'symbol'));

CREATE TABLE e_chart_availability (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_chart_availability_created_idx ON e_chart_availability (created_date DESC);
CREATE INDEX e_chart_availability_data_gin ON e_chart_availability USING gin (data jsonb_path_ops);
CREATE INDEX e_chart_availability_key_idx ON e_chart_availability ((data->>'key'));

CREATE TABLE e_chat_message (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_chat_message_created_idx ON e_chat_message (created_date DESC);
CREATE INDEX e_chat_message_data_gin ON e_chat_message USING gin (data jsonb_path_ops);

CREATE TABLE e_client_request (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_client_request_created_idx ON e_client_request (created_date DESC);
CREATE INDEX e_client_request_data_gin ON e_client_request USING gin (data jsonb_path_ops);
CREATE INDEX e_client_request_group_id_idx ON e_client_request ((data->>'group_id'));
CREATE INDEX e_client_request_user_id_idx ON e_client_request ((data->>'user_id'));
CREATE INDEX e_client_request_status_idx ON e_client_request ((data->>'status'));

CREATE TABLE e_code_route (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_code_route_created_idx ON e_code_route (created_date DESC);
CREATE INDEX e_code_route_data_gin ON e_code_route USING gin (data jsonb_path_ops);
CREATE INDEX e_code_route_key_idx ON e_code_route ((data->>'key'));
CREATE INDEX e_code_route_group_id_idx ON e_code_route ((data->>'group_id'));

CREATE TABLE e_community_post (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_community_post_created_idx ON e_community_post (created_date DESC);
CREATE INDEX e_community_post_data_gin ON e_community_post USING gin (data jsonb_path_ops);

CREATE TABLE e_connect_attempt (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_connect_attempt_created_idx ON e_connect_attempt (created_date DESC);
CREATE INDEX e_connect_attempt_data_gin ON e_connect_attempt USING gin (data jsonb_path_ops);

CREATE TABLE e_economic_event (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_economic_event_created_idx ON e_economic_event (created_date DESC);
CREATE INDEX e_economic_event_data_gin ON e_economic_event USING gin (data jsonb_path_ops);

CREATE TABLE e_engine_pass_log (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_engine_pass_log_created_idx ON e_engine_pass_log (created_date DESC);
CREATE INDEX e_engine_pass_log_data_gin ON e_engine_pass_log USING gin (data jsonb_path_ops);
CREATE INDEX e_engine_pass_log_signal_id_idx ON e_engine_pass_log ((data->>'signal_id'));

CREATE TABLE e_fx_account (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_fx_account_created_idx ON e_fx_account (created_date DESC);
CREATE INDEX e_fx_account_data_gin ON e_fx_account USING gin (data jsonb_path_ops);
CREATE INDEX e_fx_account_owner_user_id_idx ON e_fx_account ((data->>'owner_user_id'));
CREATE INDEX e_fx_account_status_idx ON e_fx_account ((data->>'status'));

CREATE TABLE e_fx_history_cache (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_fx_history_cache_created_idx ON e_fx_history_cache (created_date DESC);
CREATE INDEX e_fx_history_cache_data_gin ON e_fx_history_cache USING gin (data jsonb_path_ops);
CREATE INDEX e_fx_history_cache_key_idx ON e_fx_history_cache ((data->>'key'));
CREATE INDEX e_fx_history_cache_owner_user_id_idx ON e_fx_history_cache ((data->>'owner_user_id'));

CREATE TABLE e_fx_open_lock (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_fx_open_lock_created_idx ON e_fx_open_lock (created_date DESC);
CREATE INDEX e_fx_open_lock_data_gin ON e_fx_open_lock USING gin (data jsonb_path_ops);
CREATE INDEX e_fx_open_lock_key_idx ON e_fx_open_lock ((data->>'key'));

CREATE TABLE e_gap_heal (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_gap_heal_created_idx ON e_gap_heal (created_date DESC);
CREATE INDEX e_gap_heal_data_gin ON e_gap_heal USING gin (data jsonb_path_ops);
CREATE INDEX e_gap_heal_key_idx ON e_gap_heal ((data->>'key'));
CREATE INDEX e_gap_heal_symbol_idx ON e_gap_heal ((data->>'symbol'));

CREATE TABLE e_giveaway (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_giveaway_created_idx ON e_giveaway (created_date DESC);
CREATE INDEX e_giveaway_data_gin ON e_giveaway USING gin (data jsonb_path_ops);

CREATE TABLE e_giveaway_board (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_giveaway_board_created_idx ON e_giveaway_board (created_date DESC);
CREATE INDEX e_giveaway_board_data_gin ON e_giveaway_board USING gin (data jsonb_path_ops);
CREATE INDEX e_giveaway_board_key_idx ON e_giveaway_board ((data->>'key'));

CREATE TABLE e_giveaway_entry (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_giveaway_entry_created_idx ON e_giveaway_entry (created_date DESC);
CREATE INDEX e_giveaway_entry_data_gin ON e_giveaway_entry USING gin (data jsonb_path_ops);
CREATE INDEX e_giveaway_entry_key_idx ON e_giveaway_entry ((data->>'key'));
CREATE INDEX e_giveaway_entry_user_id_idx ON e_giveaway_entry ((data->>'user_id'));
CREATE INDEX e_giveaway_entry_status_idx ON e_giveaway_entry ((data->>'status'));

CREATE TABLE e_group (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_group_created_idx ON e_group (created_date DESC);
CREATE INDEX e_group_data_gin ON e_group USING gin (data jsonb_path_ops);

CREATE TABLE e_how_to_video (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_how_to_video_created_idx ON e_how_to_video (created_date DESC);
CREATE INDEX e_how_to_video_data_gin ON e_how_to_video USING gin (data jsonb_path_ops);

CREATE TABLE e_ib_capital_movement (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_ib_capital_movement_created_idx ON e_ib_capital_movement (created_date DESC);
CREATE INDEX e_ib_capital_movement_data_gin ON e_ib_capital_movement USING gin (data jsonb_path_ops);
CREATE INDEX e_ib_capital_movement_user_id_idx ON e_ib_capital_movement ((data->>'user_id'));
CREATE INDEX e_ib_capital_movement_group_id_idx ON e_ib_capital_movement ((data->>'group_id'));

CREATE TABLE e_ib_capital_state (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_ib_capital_state_created_idx ON e_ib_capital_state (created_date DESC);
CREATE INDEX e_ib_capital_state_data_gin ON e_ib_capital_state USING gin (data jsonb_path_ops);
CREATE INDEX e_ib_capital_state_user_id_idx ON e_ib_capital_state ((data->>'user_id'));
CREATE INDEX e_ib_capital_state_status_idx ON e_ib_capital_state ((data->>'status'));
CREATE INDEX e_ib_capital_state_group_id_idx ON e_ib_capital_state ((data->>'group_id'));

CREATE TABLE e_ib_history_state (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_ib_history_state_created_idx ON e_ib_history_state (created_date DESC);
CREATE INDEX e_ib_history_state_data_gin ON e_ib_history_state USING gin (data jsonb_path_ops);
CREATE INDEX e_ib_history_state_user_id_idx ON e_ib_history_state ((data->>'user_id'));
CREATE INDEX e_ib_history_state_status_idx ON e_ib_history_state ((data->>'status'));

CREATE TABLE e_ib_position (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_ib_position_created_idx ON e_ib_position (created_date DESC);
CREATE INDEX e_ib_position_data_gin ON e_ib_position USING gin (data jsonb_path_ops);
CREATE INDEX e_ib_position_user_id_idx ON e_ib_position ((data->>'user_id'));
CREATE INDEX e_ib_position_symbol_idx ON e_ib_position ((data->>'symbol'));
CREATE INDEX e_ib_position_group_id_idx ON e_ib_position ((data->>'group_id'));

CREATE TABLE e_ib_profile (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_ib_profile_created_idx ON e_ib_profile (created_date DESC);
CREATE INDEX e_ib_profile_data_gin ON e_ib_profile USING gin (data jsonb_path_ops);
CREATE INDEX e_ib_profile_user_id_idx ON e_ib_profile ((data->>'user_id'));
CREATE INDEX e_ib_profile_status_idx ON e_ib_profile ((data->>'status'));

CREATE TABLE e_instrument_state (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_instrument_state_created_idx ON e_instrument_state (created_date DESC);
CREATE INDEX e_instrument_state_data_gin ON e_instrument_state USING gin (data jsonb_path_ops);
CREATE INDEX e_instrument_state_symbol_idx ON e_instrument_state ((data->>'symbol'));

CREATE TABLE e_liquidity_level (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_liquidity_level_created_idx ON e_liquidity_level (created_date DESC);
CREATE INDEX e_liquidity_level_data_gin ON e_liquidity_level USING gin (data jsonb_path_ops);
CREATE INDEX e_liquidity_level_key_idx ON e_liquidity_level ((data->>'key'));
CREATE INDEX e_liquidity_level_symbol_idx ON e_liquidity_level ((data->>'symbol'));
CREATE INDEX e_liquidity_level_status_idx ON e_liquidity_level ((data->>'status'));

CREATE TABLE e_live_position (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_live_position_created_idx ON e_live_position (created_date DESC);
CREATE INDEX e_live_position_data_gin ON e_live_position USING gin (data jsonb_path_ops);
CREATE INDEX e_live_position_owner_user_id_idx ON e_live_position ((data->>'owner_user_id'));
CREATE INDEX e_live_position_symbol_idx ON e_live_position ((data->>'symbol'));

CREATE TABLE e_lounge_cache (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_lounge_cache_created_idx ON e_lounge_cache (created_date DESC);
CREATE INDEX e_lounge_cache_data_gin ON e_lounge_cache USING gin (data jsonb_path_ops);
CREATE INDEX e_lounge_cache_key_idx ON e_lounge_cache ((data->>'key'));

CREATE TABLE e_lounge_winner (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_lounge_winner_created_idx ON e_lounge_winner (created_date DESC);
CREATE INDEX e_lounge_winner_data_gin ON e_lounge_winner USING gin (data jsonb_path_ops);
CREATE INDEX e_lounge_winner_user_id_idx ON e_lounge_winner ((data->>'user_id'));

CREATE TABLE e_m_t_access_request (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_m_t_access_request_created_idx ON e_m_t_access_request (created_date DESC);
CREATE INDEX e_m_t_access_request_data_gin ON e_m_t_access_request USING gin (data jsonb_path_ops);
CREATE INDEX e_m_t_access_request_user_id_idx ON e_m_t_access_request ((data->>'user_id'));
CREATE INDEX e_m_t_access_request_group_id_idx ON e_m_t_access_request ((data->>'group_id'));
CREATE INDEX e_m_t_access_request_status_idx ON e_m_t_access_request ((data->>'status'));

CREATE TABLE e_main_admin (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_main_admin_created_idx ON e_main_admin (created_date DESC);
CREATE INDEX e_main_admin_data_gin ON e_main_admin USING gin (data jsonb_path_ops);
CREATE INDEX e_main_admin_user_id_idx ON e_main_admin ((data->>'user_id'));

CREATE TABLE e_market_candle (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_market_candle_created_idx ON e_market_candle (created_date DESC);
CREATE INDEX e_market_candle_data_gin ON e_market_candle USING gin (data jsonb_path_ops);
CREATE INDEX e_market_candle_key_idx ON e_market_candle ((data->>'key'));
CREATE INDEX e_market_candle_symbol_idx ON e_market_candle ((data->>'symbol'));

CREATE TABLE e_market_candle_backup (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_market_candle_backup_created_idx ON e_market_candle_backup (created_date DESC);
CREATE INDEX e_market_candle_backup_data_gin ON e_market_candle_backup USING gin (data jsonb_path_ops);
CREATE INDEX e_market_candle_backup_key_idx ON e_market_candle_backup ((data->>'key'));
CREATE INDEX e_market_candle_backup_symbol_idx ON e_market_candle_backup ((data->>'symbol'));

CREATE TABLE e_market_context (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_market_context_created_idx ON e_market_context (created_date DESC);
CREATE INDEX e_market_context_data_gin ON e_market_context USING gin (data jsonb_path_ops);
CREATE INDEX e_market_context_symbol_idx ON e_market_context ((data->>'symbol'));

CREATE TABLE e_market_event (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_market_event_created_idx ON e_market_event (created_date DESC);
CREATE INDEX e_market_event_data_gin ON e_market_event USING gin (data jsonb_path_ops);
CREATE INDEX e_market_event_symbol_idx ON e_market_event ((data->>'symbol'));

CREATE TABLE e_member_label (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_member_label_created_idx ON e_member_label (created_date DESC);
CREATE INDEX e_member_label_data_gin ON e_member_label USING gin (data jsonb_path_ops);
CREATE INDEX e_member_label_user_id_idx ON e_member_label ((data->>'user_id'));

CREATE TABLE e_news_cache (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_news_cache_created_idx ON e_news_cache (created_date DESC);
CREATE INDEX e_news_cache_data_gin ON e_news_cache USING gin (data jsonb_path_ops);
CREATE INDEX e_news_cache_key_idx ON e_news_cache ((data->>'key'));

CREATE TABLE e_notification (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_notification_created_idx ON e_notification (created_date DESC);
CREATE INDEX e_notification_data_gin ON e_notification USING gin (data jsonb_path_ops);

CREATE TABLE e_notification_setting (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_notification_setting_created_idx ON e_notification_setting (created_date DESC);
CREATE INDEX e_notification_setting_data_gin ON e_notification_setting USING gin (data jsonb_path_ops);
CREATE INDEX e_notification_setting_owner_user_id_idx ON e_notification_setting ((data->>'owner_user_id'));

CREATE TABLE e_onboarding_config (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_onboarding_config_created_idx ON e_onboarding_config (created_date DESC);
CREATE INDEX e_onboarding_config_data_gin ON e_onboarding_config USING gin (data jsonb_path_ops);

CREATE TABLE e_onboarding_progress (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_onboarding_progress_created_idx ON e_onboarding_progress (created_date DESC);
CREATE INDEX e_onboarding_progress_data_gin ON e_onboarding_progress USING gin (data jsonb_path_ops);

CREATE TABLE e_onboarding_setting (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_onboarding_setting_created_idx ON e_onboarding_setting (created_date DESC);
CREATE INDEX e_onboarding_setting_data_gin ON e_onboarding_setting USING gin (data jsonb_path_ops);
CREATE INDEX e_onboarding_setting_key_idx ON e_onboarding_setting ((data->>'key'));

CREATE TABLE e_onboarding_video_progress (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_onboarding_video_progress_created_idx ON e_onboarding_video_progress (created_date DESC);
CREATE INDEX e_onboarding_video_progress_data_gin ON e_onboarding_video_progress USING gin (data jsonb_path_ops);
CREATE INDEX e_onboarding_video_progress_user_id_idx ON e_onboarding_video_progress ((data->>'user_id'));

CREATE TABLE e_owner_setting (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_owner_setting_created_idx ON e_owner_setting (created_date DESC);
CREATE INDEX e_owner_setting_data_gin ON e_owner_setting USING gin (data jsonb_path_ops);
CREATE INDEX e_owner_setting_key_idx ON e_owner_setting ((data->>'key'));

CREATE TABLE e_paper_pullback (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_paper_pullback_created_idx ON e_paper_pullback (created_date DESC);
CREATE INDEX e_paper_pullback_data_gin ON e_paper_pullback USING gin (data jsonb_path_ops);
CREATE INDEX e_paper_pullback_key_idx ON e_paper_pullback ((data->>'key'));
CREATE INDEX e_paper_pullback_symbol_idx ON e_paper_pullback ((data->>'symbol'));
CREATE INDEX e_paper_pullback_status_idx ON e_paper_pullback ((data->>'status'));

CREATE TABLE e_placed_trade (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_placed_trade_created_idx ON e_placed_trade (created_date DESC);
CREATE INDEX e_placed_trade_data_gin ON e_placed_trade USING gin (data jsonb_path_ops);
CREATE INDEX e_placed_trade_owner_user_id_idx ON e_placed_trade ((data->>'owner_user_id'));
CREATE INDEX e_placed_trade_symbol_idx ON e_placed_trade ((data->>'symbol'));

CREATE TABLE e_pnl_cache (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_pnl_cache_created_idx ON e_pnl_cache (created_date DESC);
CREATE INDEX e_pnl_cache_data_gin ON e_pnl_cache USING gin (data jsonb_path_ops);
CREATE INDEX e_pnl_cache_key_idx ON e_pnl_cache ((data->>'key'));
CREATE INDEX e_pnl_cache_owner_user_id_idx ON e_pnl_cache ((data->>'owner_user_id'));

CREATE TABLE e_portal_health_log (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_portal_health_log_created_idx ON e_portal_health_log (created_date DESC);
CREATE INDEX e_portal_health_log_data_gin ON e_portal_health_log USING gin (data jsonb_path_ops);
CREATE INDEX e_portal_health_log_user_id_idx ON e_portal_health_log ((data->>'user_id'));
CREATE INDEX e_portal_health_log_status_idx ON e_portal_health_log ((data->>'status'));

CREATE TABLE e_push_subscription (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_push_subscription_created_idx ON e_push_subscription (created_date DESC);
CREATE INDEX e_push_subscription_data_gin ON e_push_subscription USING gin (data jsonb_path_ops);
CREATE INDEX e_push_subscription_owner_user_id_idx ON e_push_subscription ((data->>'owner_user_id'));

CREATE TABLE e_quote_cache (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_quote_cache_created_idx ON e_quote_cache (created_date DESC);
CREATE INDEX e_quote_cache_data_gin ON e_quote_cache USING gin (data jsonb_path_ops);
CREATE INDEX e_quote_cache_symbol_idx ON e_quote_cache ((data->>'symbol'));

CREATE TABLE e_quote_source_stat (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_quote_source_stat_created_idx ON e_quote_source_stat (created_date DESC);
CREATE INDEX e_quote_source_stat_data_gin ON e_quote_source_stat USING gin (data jsonb_path_ops);
CREATE INDEX e_quote_source_stat_key_idx ON e_quote_source_stat ((data->>'key'));

CREATE TABLE e_reconnect_run (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_reconnect_run_created_idx ON e_reconnect_run (created_date DESC);
CREATE INDEX e_reconnect_run_data_gin ON e_reconnect_run USING gin (data jsonb_path_ops);
CREATE INDEX e_reconnect_run_key_idx ON e_reconnect_run ((data->>'key'));
CREATE INDEX e_reconnect_run_status_idx ON e_reconnect_run ((data->>'status'));

CREATE TABLE e_relay_stream_status (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_relay_stream_status_created_idx ON e_relay_stream_status (created_date DESC);
CREATE INDEX e_relay_stream_status_data_gin ON e_relay_stream_status USING gin (data jsonb_path_ops);
CREATE INDEX e_relay_stream_status_key_idx ON e_relay_stream_status ((data->>'key'));

CREATE TABLE e_repair_log (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_repair_log_created_idx ON e_repair_log (created_date DESC);
CREATE INDEX e_repair_log_data_gin ON e_repair_log USING gin (data jsonb_path_ops);
CREATE INDEX e_repair_log_symbol_idx ON e_repair_log ((data->>'symbol'));

CREATE TABLE e_runtime_cache (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_runtime_cache_created_idx ON e_runtime_cache (created_date DESC);
CREATE INDEX e_runtime_cache_data_gin ON e_runtime_cache USING gin (data jsonb_path_ops);
CREATE INDEX e_runtime_cache_key_idx ON e_runtime_cache ((data->>'key'));

CREATE TABLE e_scanner_rate_start (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_scanner_rate_start_created_idx ON e_scanner_rate_start (created_date DESC);
CREATE INDEX e_scanner_rate_start_data_gin ON e_scanner_rate_start USING gin (data jsonb_path_ops);
CREATE INDEX e_scanner_rate_start_key_idx ON e_scanner_rate_start ((data->>'key'));

CREATE TABLE e_scanner_signal (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_scanner_signal_created_idx ON e_scanner_signal (created_date DESC);
CREATE INDEX e_scanner_signal_data_gin ON e_scanner_signal USING gin (data jsonb_path_ops);
CREATE INDEX e_scanner_signal_symbol_idx ON e_scanner_signal ((data->>'symbol'));
CREATE INDEX e_scanner_signal_status_idx ON e_scanner_signal ((data->>'status'));

CREATE TABLE e_scanner_signal_shown (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_scanner_signal_shown_created_idx ON e_scanner_signal_shown (created_date DESC);
CREATE INDEX e_scanner_signal_shown_data_gin ON e_scanner_signal_shown USING gin (data jsonb_path_ops);
CREATE INDEX e_scanner_signal_shown_key_idx ON e_scanner_signal_shown ((data->>'key'));
CREATE INDEX e_scanner_signal_shown_symbol_idx ON e_scanner_signal_shown ((data->>'symbol'));

CREATE TABLE e_setup (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_setup_created_idx ON e_setup (created_date DESC);
CREATE INDEX e_setup_data_gin ON e_setup USING gin (data jsonb_path_ops);

CREATE TABLE e_setup_record (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_setup_record_created_idx ON e_setup_record (created_date DESC);
CREATE INDEX e_setup_record_data_gin ON e_setup_record USING gin (data jsonb_path_ops);
CREATE INDEX e_setup_record_symbol_idx ON e_setup_record ((data->>'symbol'));
CREATE INDEX e_setup_record_status_idx ON e_setup_record ((data->>'status'));

CREATE TABLE e_signal (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_signal_created_idx ON e_signal (created_date DESC);
CREATE INDEX e_signal_data_gin ON e_signal USING gin (data jsonb_path_ops);
CREATE INDEX e_signal_group_id_idx ON e_signal ((data->>'group_id'));
CREATE INDEX e_signal_pair_idx ON e_signal ((data->>'pair'));
CREATE INDEX e_signal_status_idx ON e_signal ((data->>'status'));

CREATE TABLE e_signal_channel (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_signal_channel_created_idx ON e_signal_channel (created_date DESC);
CREATE INDEX e_signal_channel_data_gin ON e_signal_channel USING gin (data jsonb_path_ops);

CREATE TABLE e_signal_ingest_log (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_signal_ingest_log_created_idx ON e_signal_ingest_log (created_date DESC);
CREATE INDEX e_signal_ingest_log_data_gin ON e_signal_ingest_log USING gin (data jsonb_path_ops);
CREATE INDEX e_signal_ingest_log_pair_idx ON e_signal_ingest_log ((data->>'pair'));

CREATE TABLE e_signal_lag (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_signal_lag_created_idx ON e_signal_lag (created_date DESC);
CREATE INDEX e_signal_lag_data_gin ON e_signal_lag USING gin (data jsonb_path_ops);
CREATE INDEX e_signal_lag_signal_id_idx ON e_signal_lag ((data->>'signal_id'));
CREATE INDEX e_signal_lag_pair_idx ON e_signal_lag ((data->>'pair'));

CREATE TABLE e_signal_pulse (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_signal_pulse_created_idx ON e_signal_pulse (created_date DESC);
CREATE INDEX e_signal_pulse_data_gin ON e_signal_pulse USING gin (data jsonb_path_ops);
CREATE INDEX e_signal_pulse_key_idx ON e_signal_pulse ((data->>'key'));
CREATE INDEX e_signal_pulse_signal_id_idx ON e_signal_pulse ((data->>'signal_id'));
CREATE INDEX e_signal_pulse_pair_idx ON e_signal_pulse ((data->>'pair'));

CREATE TABLE e_signal_source (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_signal_source_created_idx ON e_signal_source (created_date DESC);
CREATE INDEX e_signal_source_data_gin ON e_signal_source USING gin (data jsonb_path_ops);
CREATE INDEX e_signal_source_key_idx ON e_signal_source ((data->>'key'));

CREATE TABLE e_support_report (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_support_report_created_idx ON e_support_report (created_date DESC);
CREATE INDEX e_support_report_data_gin ON e_support_report USING gin (data jsonb_path_ops);
CREATE INDEX e_support_report_user_id_idx ON e_support_report ((data->>'user_id'));
CREATE INDEX e_support_report_group_id_idx ON e_support_report ((data->>'group_id'));
CREATE INDEX e_support_report_status_idx ON e_support_report ((data->>'status'));

CREATE TABLE e_symbol_data_issue (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_symbol_data_issue_created_idx ON e_symbol_data_issue (created_date DESC);
CREATE INDEX e_symbol_data_issue_data_gin ON e_symbol_data_issue USING gin (data jsonb_path_ops);
CREATE INDEX e_symbol_data_issue_key_idx ON e_symbol_data_issue ((data->>'key'));
CREATE INDEX e_symbol_data_issue_symbol_idx ON e_symbol_data_issue ((data->>'symbol'));

CREATE TABLE e_telegram_config (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_telegram_config_created_idx ON e_telegram_config (created_date DESC);
CREATE INDEX e_telegram_config_data_gin ON e_telegram_config USING gin (data jsonb_path_ops);

CREATE TABLE e_trade_journal (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_trade_journal_created_idx ON e_trade_journal (created_date DESC);
CREATE INDEX e_trade_journal_data_gin ON e_trade_journal USING gin (data jsonb_path_ops);
CREATE INDEX e_trade_journal_symbol_idx ON e_trade_journal ((data->>'symbol'));
CREATE INDEX e_trade_journal_signal_id_idx ON e_trade_journal ((data->>'signal_id'));
CREATE INDEX e_trade_journal_owner_user_id_idx ON e_trade_journal ((data->>'owner_user_id'));

CREATE TABLE e_trade_signal (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_trade_signal_created_idx ON e_trade_signal (created_date DESC);
CREATE INDEX e_trade_signal_data_gin ON e_trade_signal USING gin (data jsonb_path_ops);
CREATE INDEX e_trade_signal_symbol_idx ON e_trade_signal ((data->>'symbol'));
CREATE INDEX e_trade_signal_status_idx ON e_trade_signal ((data->>'status'));

CREATE TABLE e_trade_speed (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_trade_speed_created_idx ON e_trade_speed (created_date DESC);
CREATE INDEX e_trade_speed_data_gin ON e_trade_speed USING gin (data jsonb_path_ops);

CREATE TABLE e_user (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_user_created_idx ON e_user (created_date DESC);
CREATE INDEX e_user_data_gin ON e_user USING gin (data jsonb_path_ops);
CREATE INDEX e_user_group_id_idx ON e_user ((data->>'group_id'));

CREATE TABLE e_zone_gate (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX e_zone_gate_created_idx ON e_zone_gate (created_date DESC);
CREATE INDEX e_zone_gate_data_gin ON e_zone_gate USING gin (data jsonb_path_ops);
CREATE INDEX e_zone_gate_key_idx ON e_zone_gate ((data->>'key'));
CREATE INDEX e_zone_gate_symbol_idx ON e_zone_gate ((data->>'symbol'));

CREATE TABLE IF NOT EXISTS e_billing_account (
  id text PRIMARY KEY,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_by_id text,
  is_sample boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS e_billing_account_created_idx ON e_billing_account (created_date DESC);
CREATE INDEX IF NOT EXISTS e_billing_account_data_gin ON e_billing_account USING gin (data jsonb_path_ops);
CREATE INDEX IF NOT EXISTS e_billing_account_user_idx ON e_billing_account ((data->>'user_id'));
CREATE INDEX IF NOT EXISTS e_billing_account_customer_idx ON e_billing_account ((data->>'stripe_customer_id'));
